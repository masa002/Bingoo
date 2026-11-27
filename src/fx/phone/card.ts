import './card.css'
import { sfx } from '../../audio'
import { GOLD } from '../theme'
import { Timeline, el, prefersReducedMotion } from '../runtime'

// スマホのビンゴカード（5×5）。
// 状態は setMarks でそのまま描き、変化の瞬間は stamp / celebrateLine などの演出で見せる。
// マスの位置は「行×5＋列」。中央は FREE（cells の値は 0）。
//
//   const card = new CardView(slot)   // 横幅いっぱい（最大 362px で中央寄せ。390px の画面なら左右 14px）
//   card.setCells(cells)
//   card.setMarks(mask, { waiting: [7] })
//   await card.deal()
//   await card.stamp(7)
//
// 演出の途中のマスは setMarks で上書きせず、演出が終わったときに最新の状態で描き直す。
// 下の小さな部品（play / settle / shake / sparkBurst / ring / boxIn）は、スマホのほかの演出（aori.ts・spin.ts）でも使う

export interface CardMarks {
  waiting?: readonly number[] // リーチで、あと 1 つのマス
  line?: readonly number[] // そろったラインのマス
}

const LETTERS = ['B', 'I', 'N', 'G', 'O'] as const
const INK = ['#ff4f8b', '#e3206e', '#ff86ad'] as const
const SIZE = 5

// 裏から表へめくる（1 枚ずつ遠近を付ける）
const FLIP: Keyframe[] = [
  { transform: 'perspective(420px) rotateY(180deg) scale(0.92)' },
  { transform: 'perspective(420px) rotateY(-12deg) scale(1.04)', offset: 0.7 },
  { transform: 'perspective(420px) rotateY(0deg) scale(1)' },
]

// ---- 演出の小さな部品 --------------------------------------------------------

export interface PlayOptions {
  delay?: number
  easing?: string
  fill?: FillMode
  composite?: CompositeOperation
  min?: number // 実時間での最短の長さ（ms）。速度を上げても、光の立ち上がりなどを速くしすぎないため
}

// Web Animations を Timeline の速度で再生する。終わるか取り消されたら解決する
export function play(node: Element, frames: Keyframe[], ms: number, tl: Timeline, o: PlayOptions = {}): Promise<void> {
  if (tl.cancelled) return Promise.resolve()
  const a = node.animate(frames, {
    duration: Math.max(1, tl.ms(ms), o.min ?? 0),
    delay: tl.ms(o.delay ?? 0),
    easing: o.easing ?? 'ease-out',
    fill: o.fill ?? 'none',
    composite: o.composite ?? 'replace',
  })
  return a.finished.then(
    () => undefined,
    () => undefined,
  )
}

// 今の見た目のままアニメーションを片付ける（fill で残っていた値をインラインの style に移す）
export function settle(node: Element): void {
  for (const a of node.getAnimations()) {
    try {
      a.commitStyles()
    } catch {
      // 表示されていない要素では移せないので、そのまま止める
    }
    a.cancel()
  }
}

// 揺れ（金と虹のときだけ使う）。8px 以内、実時間で 300ms 以内に収める
export function shake(node: Element, tl: Timeline, px = 6, ms = 260): void {
  if (tl.cancelled || prefersReducedMotion()) return
  const a = Math.min(8, px)
  node.animate(
    [
      { transform: 'translate(0px, 0px)' },
      { transform: `translate(${-a}px, ${a * 0.4}px)` },
      { transform: `translate(${a * 0.8}px, ${-a * 0.3}px)` },
      { transform: `translate(${-a * 0.5}px, ${a * 0.2}px)` },
      { transform: `translate(${a * 0.25}px, 0px)` },
      { transform: 'translate(0px, 0px)' },
    ],
    { duration: Math.min(300, tl.ms(ms)), easing: 'ease-out', composite: 'add' },
  )
}

export interface SparkOptions {
  count?: number
  colors?: readonly string[]
  dist?: number // 飛ぶ距離（px）
  size?: number
  ms?: number
  shape?: 'diamond' | 'dot' | 'star' // star は ✦ の文字
  up?: number // 上向きの偏り（0〜1）
}

// 小さな火花を (x, y) から散らす。layer は position が relative か absolute の要素
export function sparkBurst(layer: HTMLElement, x: number, y: number, tl: Timeline, o: SparkOptions = {}): void {
  if (tl.cancelled || prefersReducedMotion()) return
  const n = o.count ?? 10
  const colors = o.colors ?? GOLD
  const shape = o.shape ?? 'diamond'
  for (let i = 0; i < n; i++) {
    const color = colors[i % colors.length]
    const size = (o.size ?? 7) * (0.6 + Math.random() * 0.8)
    const s = el('i', `fxc-spark is-${shape}`, shape === 'star' ? '✦' : '')
    s.style.left = `${x}px`
    s.style.top = `${y}px`
    if (shape === 'star') {
      s.style.color = color
      s.style.fontSize = `${size * 1.8}px`
    } else {
      s.style.width = s.style.height = `${size}px`
      s.style.background = color
    }
    layer.append(s)
    const ang = (i / n) * Math.PI * 2 + Math.random() * 0.8
    const d = (o.dist ?? 40) * (0.55 + Math.random() * 0.7)
    const dx = Math.cos(ang) * d
    const dy = Math.sin(ang) * d - (o.up ?? 0) * d
    const spin = (Math.random() - 0.5) * 300
    void play(
      s,
      [
        { transform: 'translate(-50%, -50%) translate(0px, 0px) scale(0.3) rotate(0deg)', opacity: 1 },
        { transform: `translate(-50%, -50%) translate(${dx * 0.8}px, ${dy * 0.8}px) scale(1) rotate(${spin * 0.6}deg)`, opacity: 1, offset: 0.55 },
        { transform: `translate(-50%, -50%) translate(${dx}px, ${dy + 10}px) scale(0.2) rotate(${spin}deg)`, opacity: 0 },
      ],
      (o.ms ?? 600) * (0.8 + Math.random() * 0.4),
      tl,
      { easing: 'cubic-bezier(.2,.7,.3,1)' },
    ).then(() => s.remove())
  }
}

// 広がって消える輪
export function ring(layer: HTMLElement, x: number, y: number, d: number, color: string, tl: Timeline, ms = 460): void {
  if (tl.cancelled || prefersReducedMotion()) return
  const r = el('i', 'fxc-ring')
  r.style.cssText = `left:${x - d / 2}px;top:${y - d / 2}px;width:${d}px;height:${d}px;color:${color}`
  layer.append(r)
  void play(r, [{ transform: 'scale(0.5)', opacity: 0.95 }, { transform: 'scale(1.55)', opacity: 0 }], ms, tl, {
    easing: 'cubic-bezier(.2,.8,.3,1)',
  }).then(() => r.remove())
}

// node の位置と大きさを、ref の中の座標（縮小表示の前の px）で返す
export function boxIn(node: Element, ref: HTMLElement): { x: number; y: number; w: number; h: number } {
  const r = node.getBoundingClientRect()
  const b = ref.getBoundingClientRect()
  const k = b.width / (ref.offsetWidth || b.width || 1) || 1
  return { x: (r.left - b.left) / k, y: (r.top - b.top) / k, w: r.width / k, h: r.height / k }
}

// カードのライン（横・縦・斜め）
const LINES: readonly (readonly number[])[] = (() => {
  const r = [...Array(SIZE).keys()]
  return [
    ...r.map((row) => r.map((c) => row * SIZE + c)),
    ...r.map((c) => r.map((row) => row * SIZE + c)),
    r.map((i) => i * SIZE + i),
    r.map((i) => i * SIZE + (SIZE - 1 - i)),
  ]
})()

// ---- カード ------------------------------------------------------------------

export class CardView {
  readonly el: HTMLElement
  private readonly tl: Timeline
  private readonly head: HTMLElement
  private readonly grid: HTMLElement
  private readonly fx: HTMLElement
  private cells: number[] = []
  private nodes: HTMLElement[] = []
  private mask = 0
  private marks = { waiting: new Set<number>(), line: new Set<number>() }
  private readonly busy = new Set<number>() // 演出の途中のマス（setMarks で上書きしない）

  constructor(host: HTMLElement, o: { speed?: number } = {}) {
    this.el = el('div', 'fxc')
    const head = `<div class="fxc-head">${LETTERS.map((l) => `<span>${l}</span>`).join('')}</div>`
    this.el.innerHTML = `<div class="fxc-body">${head}<div class="fxc-grid"></div></div><div class="fxc-fx"></div>`
    this.head = this.el.querySelector<HTMLElement>('.fxc-head')!
    this.grid = this.el.querySelector<HTMLElement>('.fxc-grid')!
    this.fx = this.el.querySelector<HTMLElement>('.fxc-fx')!
    host.append(this.el)
    this.tl = new Timeline(o.speed ?? 1)
    this.applySpeed()
  }

  setSpeed(speed: number): void {
    this.tl.speed = speed
    this.applySpeed()
  }

  // くり返す演出も速度に合わせて縮めるが、脈動は 1 秒に約 1 回までに抑える
  private applySpeed(): void {
    this.el.style.setProperty('--fxc-wait-ms', `${Math.round(Math.max(900, 1800 / this.tl.speed))}ms`)
  }

  setCells(cells: readonly number[]): void {
    this.cells = Array.from({ length: SIZE * SIZE }, (_, i) => cells[i] ?? 0)
    this.busy.clear()
    this.nodes = this.cells.map((num, i) => {
      const free = num === 0
      const node = el(
        'div',
        free ? 'fxc-cell is-free' : 'fxc-cell',
        `<div class="fxc-face"><i class="fxc-ink"></i><b class="fxc-num">${free ? 'FREE' : num}</b><i class="fxc-frame"></i></div><div class="fxc-back"></div>`,
      )
      node.dataset.i = String(i)
      return node
    })
    this.grid.replaceChildren(...this.nodes)
    this.render()
  }

  setMarks(mask: number, marks: CardMarks = {}): void {
    this.mask = mask
    this.marks = {
      waiting: new Set(marks.waiting ?? []),
      line: new Set(marks.line ?? []),
    }
    this.render()
  }

  private render(): void {
    for (let i = 0; i < this.nodes.length; i++) this.apply(i)
  }

  // 1 マスの見た目を状態に合わせる（演出の途中のマスは触らない。ほかの層が付けたクラスも残す）
  private apply(i: number): void {
    const node = this.nodes[i]
    if (!node || this.busy.has(i)) return
    const on = this.cells[i] === 0 || (this.mask & (1 << i)) !== 0
    const c = node.classList
    c.toggle('is-on', on)
    c.toggle('is-wait', !on && this.marks.waiting.has(i))
    c.toggle('is-line', on && this.marks.line.has(i))
  }

  private lock(i: number): HTMLElement {
    this.busy.add(i)
    const node = this.nodes[i]
    node.classList.add('is-anim')
    return node
  }

  private unlock(i: number): void {
    this.busy.delete(i)
    this.nodes[i]?.classList.remove('is-anim', 'is-stamping')
    this.apply(i)
  }

  // マスの中心（カードの中の座標）
  private center(i: number): { x: number; y: number; w: number } {
    const b = boxIn(this.nodes[i], this.el)
    return { x: b.x + b.w / 2, y: b.y + b.h / 2, w: b.w }
  }

  private part(i: number, selector: string): HTMLElement {
    return this.nodes[i].querySelector<HTMLElement>(selector)!
  }

  // ---- 番号が当たって穴が開く: ゴム印が押されて、インクが弾ける -----------------

  async stamp(cell: number): Promise<void> {
    const node = this.nodes[cell]
    if (!node) return
    const tl = this.tl
    this.mask |= 1 << cell
    this.marks.waiting.delete(cell)
    const ink = this.part(cell, '.fxc-ink')
    if (prefersReducedMotion()) {
      sfx.stamp()
      this.apply(cell)
      await play(ink, [{ opacity: 0 }, { opacity: 1 }], 240, tl)
      return
    }
    this.lock(cell)
    node.classList.remove('is-wait', 'is-line')
    node.classList.add('is-on', 'is-stamping')
    const { x, y, w } = this.center(cell)
    const d = w * 0.92
    const head = el('i', 'fxc-stamper')
    head.style.cssText = `left:${x - d / 2}px;top:${y - d / 2}px;width:${d}px;height:${d}px`
    this.fx.append(head)
    void play(
      head,
      [
        { transform: 'translateY(-38px) scale(1.75)', opacity: 0 },
        { transform: 'translateY(-4px) scale(1.06)', opacity: 1, offset: 0.42 },
        { transform: 'translateY(0px) scale(0.94)', opacity: 1, offset: 0.52 },
        { transform: 'translateY(-6px) scale(1.02)', opacity: 0.9, offset: 0.7 },
        { transform: 'translateY(-34px) scale(1.3)', opacity: 0 },
      ],
      380,
      tl,
      { easing: 'cubic-bezier(.45,0,.55,1)' },
    ).then(() => head.remove())
    await tl.wait(195)
    if (tl.cancelled) return
    // 押した瞬間: インクが付いて、マスが沈んでから弾む
    sfx.stamp()
    node.classList.remove('is-stamping')
    void play(
      ink,
      [
        { transform: 'scale(1.4)', opacity: 0 },
        { transform: 'scale(0.88)', opacity: 1, offset: 0.4 },
        { transform: 'scale(1.05)', opacity: 1, offset: 0.72 },
        { transform: 'scale(1)', opacity: 1 },
      ],
      380,
      tl,
    )
    void play(
      node,
      [
        { transform: 'scale(1)' },
        { transform: 'scale(0.86, 0.82)', offset: 0.22 },
        { transform: 'scale(1.12)', offset: 0.55 },
        { transform: 'scale(0.97)', offset: 0.8 },
        { transform: 'scale(1)' },
      ],
      440,
      tl,
    )
    void play(this.part(cell, '.fxc-num'), [{ transform: 'scale(1.3)' }, { transform: 'scale(1)' }], 320, tl, {
      easing: 'cubic-bezier(.2,1.6,.4,1)',
    })
    sparkBurst(this.fx, x, y, tl, { count: 8, colors: INK, dist: w * 0.62, size: 6, ms: 440, shape: 'dot' })
    ring(this.fx, x, y, w * 0.86, '#ff6a9e', tl)
    await tl.wait(460)
    this.unlock(cell)
  }

  // ---- そろったラインに光が走る ---------------------------------------------

  async celebrateLine(cells: readonly number[]): Promise<void> {
    const tl = this.tl
    const set = new Set(cells.filter((i) => i >= 0 && i < this.nodes.length))
    if (!set.size) return
    for (const i of set) this.marks.line.add(i)
    if (prefersReducedMotion()) {
      this.render()
      return
    }
    // 先に setMarks で金になっていても、いったん戻して、光が通ったマスから金にする
    const held = [...set].filter((i) => !this.busy.has(i))
    for (const i of held) {
      this.busy.add(i)
      this.nodes[i].classList.remove('is-line')
    }
    // 渡されたマスに含まれるラインごとに走らせる（ラインにならないときは番号順に）
    const full = LINES.filter((line) => line.every((i) => set.has(i)))
    const runs = full.length ? full : [[...set].sort((a, b) => a - b)]
    const RUN = 460
    const GAP = 280
    runs.forEach((line, k) => tl.at(k * GAP, () => this.runLine(line, RUN)))
    await tl.wait((runs.length - 1) * GAP + RUN + 60)
    for (const i of held) this.busy.delete(i)
    if (tl.cancelled) return
    this.render()
    // 走りきったら、カードの縁が金に光る（金なので少し揺らす）
    void play(
      this.el,
      [
        { boxShadow: '0 0 0 rgba(245,197,66,0)' },
        { boxShadow: '0 0 36px rgba(245,197,66,0.85)', offset: 0.3 },
        { boxShadow: '0 0 0 rgba(245,197,66,0)' },
      ],
      800,
      tl,
    )
    shake(this.el, tl, 4, 220)
    await tl.wait(500)
    this.render()
  }

  private runLine(line: readonly number[], ms: number): void {
    const tl = this.tl
    const a = this.center(line[0])
    const b = this.center(line[line.length - 1])
    const len = Math.max(1, Math.hypot(b.x - a.x, b.y - a.y))
    const track = el('div', 'fxc-track', '<i class="fxc-trail"></i><i class="fxc-comet"></i>')
    track.style.cssText = `left:${a.x}px;top:${a.y}px;width:${len}px;transform:rotate(${Math.atan2(b.y - a.y, b.x - a.x)}rad)`
    this.fx.append(track)
    const trail = track.firstElementChild!
    const comet = track.lastElementChild!
    void play(trail, [{ transform: 'scaleX(0)' }, { transform: 'scaleX(1)' }], ms, tl, { easing: 'linear', fill: 'forwards' }).then(() =>
      play(trail, [{ opacity: 1 }, { opacity: 0 }], 380, tl, { fill: 'forwards' }),
    )
    void play(
      comet,
      [
        { transform: 'translate(-50%, -50%) translateX(0px) scale(1)', opacity: 1 },
        { transform: `translate(-50%, -50%) translateX(${len}px) scale(1.3)`, opacity: 1 },
      ],
      ms,
      tl,
      { easing: 'linear', fill: 'forwards' },
    ).then(() =>
      play(
        comet,
        [
          { transform: `translate(-50%, -50%) translateX(${len}px) scale(1.3)`, opacity: 1 },
          { transform: `translate(-50%, -50%) translateX(${len}px) scale(2.4)`, opacity: 0 },
        ],
        240,
        tl,
        { fill: 'forwards' },
      ),
    )
    line.forEach((i, j) => tl.at((ms * j) / Math.max(1, line.length - 1), () => this.lineHit(i)))
    tl.at(ms + 420, () => track.remove())
  }

  private lineHit(i: number): void {
    const node = this.nodes[i]
    if (!node) return
    const tl = this.tl
    node.classList.add('is-line', 'is-pop')
    const shine = el('i', 'fxc-shine')
    shine.style.setProperty('--fxc-shine-run', `${Math.round(tl.ms(480))}ms`)
    this.part(i, '.fxc-face').append(shine)
    void play(node, [{ transform: 'scale(1)' }, { transform: 'scale(1.16)', offset: 0.35 }, { transform: 'scale(1)' }], 340, tl, {
      easing: 'cubic-bezier(.2,.8,.3,1)',
    }).then(() => node.classList.remove('is-pop'))
    tl.at(520, () => shine.remove())
    const { x, y, w } = this.center(i)
    sparkBurst(this.fx, x, y, tl, { count: 6, colors: GOLD, dist: w * 0.75, size: 7, ms: 560, shape: 'star' })
  }

  // ---- 配る: カードが置かれ、マスが 1 枚ずつめくれる --------------------------

  async deal(): Promise<void> {
    const tl = this.tl
    if (prefersReducedMotion()) {
      await play(this.el, [{ opacity: 0 }, { opacity: 1 }], 300, tl)
      return
    }
    this.el.classList.add('is-dealing')
    void play(
      this.el,
      [
        { opacity: 0, transform: 'translateY(28px) scale(0.96)' },
        { opacity: 1, transform: 'translateY(-3px) scale(1.005)', offset: 0.7 },
        { opacity: 1, transform: 'none' },
      ],
      420,
      tl,
      { easing: 'cubic-bezier(.2,.8,.3,1)' },
    )
    this.head.querySelectorAll('span').forEach((s, i) => {
      void play(
        s,
        [
          { opacity: 0, transform: 'translateY(-16px) scale(0.5)' },
          { opacity: 1, transform: 'translateY(2px) scale(1.12)', offset: 0.65 },
          { opacity: 1, transform: 'none' },
        ],
        320,
        tl,
        { delay: 140 + i * 60, fill: 'backwards' },
      )
    })
    // 左上から右下へ、斜めの波でめくる
    let last = 0
    this.nodes.forEach((node, i) => {
      const delay = 260 + (Math.floor(i / SIZE) + (i % SIZE)) * 48
      last = Math.max(last, delay)
      void play(node, FLIP, 320, tl, { delay, fill: 'backwards', easing: 'cubic-bezier(.3,.5,.3,1)' })
    })
    await tl.wait(last + 360)
    this.el.classList.remove('is-dealing')
    if (tl.cancelled) return
    this.freePop()
    await tl.wait(140)
    this.gloss(620)
    await tl.wait(560)
  }

  private freePop(): void {
    const tl = this.tl
    const i = this.cells.indexOf(0)
    if (!this.nodes[i]) return
    void play(
      this.part(i, '.fxc-ink'),
      [{ transform: 'scale(1.8)', opacity: 0 }, { transform: 'scale(0.9)', opacity: 1, offset: 0.55 }, { transform: 'scale(1)', opacity: 1 }],
      340,
      tl,
      { easing: 'cubic-bezier(.2,.8,.3,1)' },
    )
    void play(
      this.part(i, '.fxc-num'),
      [{ transform: 'scale(0.4)', opacity: 0 }, { transform: 'scale(1.15)', opacity: 1, offset: 0.6 }, { transform: 'scale(1)', opacity: 1 }],
      340,
      tl,
    )
    const { x, y, w } = this.center(i)
    sparkBurst(this.fx, x, y, tl, { count: 8, colors: GOLD, dist: w * 0.8, size: 7, ms: 560, shape: 'star' })
  }

  // カード全体を光沢がなでる
  private gloss(ms: number): void {
    const g = el('i', 'fxc-gloss', '<i></i>')
    this.el.append(g)
    void play(g.firstElementChild!, [{ transform: 'translateX(-120%) skewX(-16deg)' }, { transform: 'translateX(320%) skewX(-16deg)' }], ms, this.tl, {
      easing: 'cubic-bezier(.4,0,.2,1)',
    }).then(() => g.remove())
  }

  destroy(): void {
    this.tl.cancel()
    this.el.remove()
  }
}
