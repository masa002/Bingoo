import { bgm, engine, sfx, type BgmScene } from '../audio'
import { LETTERS } from '../core/card'
import { MY_TIER_WORD, TIER_QUIET } from '../core/show'
import type { Player } from '../core/game'
import type { Clock } from '../demo/clock'
import { Particles, RAINBOW } from '../fx/particles'
import { DrawMachine } from '../fx/stage/draw'
import { playFinalBall } from '../fx/stage/events'
import type { LocalHub } from '../net/hub'
import type { Msg, MsgOf, Phase, Totals, Who } from '../net/protocol'
import { countUp, esc, fit, fmt, h, q, tierGuide } from './dom'

// 会場の大画面（1920×1080 で組んで縮小表示する）。抽選機と「この 1 球で」の予告の演出は fx/ の部品で、
// この画面は HUD・結果・会場ビュー・番号の盤と、メッセージから部品への振り分けを受け持つ。音（PA）はこの画面だけが鳴らす

export type VenueSource = () => readonly Player[]

// 本番（サーバーにつないだ会場の大画面）用の指定。何も渡さなければ、いままでのデモ
export interface StageOptions {
  // 受付の画面に出す、参加の案内（QR・URL・コード）。呼ぶ側が作って渡す（QR の部品をデモに持ち込まないため）。
  // 渡すと本番の動きになる: 「会場のようす」（デモ用）を出さない・人数は「参加 N 人」・
  // つなぎ直したら snapshot.live.phase を見て、受付でなければ盤と HUD をいまの状態にする
  live?: { joinHtml: string }
}

const STAGE_HTML = `
<header class="st-hud">
  <div class="st-logo">BINGOO</div>
  <div class="st-stat"><span>参加</span><b data-k="size">0</b><small>人</small></div>
  <div class="st-stat"><span>リーチ</span><b data-k="reach">0</b><small>人</small></div>
  <div class="st-stat"><span>ビンゴ</span><b data-k="bingo">0</b><small>人</small></div>
  <div class="st-stat"><span>景品 残り</span><b data-k="left">0</b><small data-k="of">個</small></div>
  <div class="st-odds">ビンゴになる番号 残り <b data-k="hits">0</b><small>個</small></div>
</header>
<section class="st-result">
  <div class="st-last"><small>今回の番号</small><b>--</b></div>
  <div class="st-chips">
    <div class="chip"><span>当たった人</span><b data-r="hits"></b></div>
    <div class="chip"><span>リーチになった人</span><b data-r="reach"></b></div>
    <div class="chip chip-bingo"><span>ビンゴ</span><b data-r="bingo"></b></div>
  </div>
  <ol class="st-names"></ol>
</section>
<section class="st-venue">
  <span class="st-venue-label">会場のようす</span>
  <canvas width="606" height="170"></canvas>
  <span class="st-venue-legend"><i class="r"></i>リーチ<i class="g"></i>いま当たった人<i class="m"></i>あなた</span>
</section>
<div class="st-board"></div>
<canvas class="st-fx" width="1920" height="1080"></canvas>
<div class="st-overlay"></div>
`

export class StageView {
  private readonly root: HTMLDivElement
  private readonly fx: Particles
  private readonly venue: Venue
  private readonly machine: DrawMachine
  private timers: number[] = []
  private drawn = new Set<number>()
  private last = 0
  private scene: BgmScene = 'reception'
  private firstBingo = false
  private resultTimer = 0
  private readonly live: StageOptions['live']

  constructor(
    host: HTMLElement,
    hub: LocalHub,
    private readonly clock: Clock,
    venueSource: VenueSource,
    opts: StageOptions = {},
  ) {
    this.live = opts.live
    this.root = h('div', this.live ? 'stage live' : 'stage', STAGE_HTML)
    host.append(this.root)
    fit(this.root, 1920, 1080)
    this.fx = new Particles(this.$<HTMLCanvasElement>('.st-fx'))
    this.venue = new Venue(this.$<HTMLCanvasElement>('.st-venue canvas'), this.$('.st-venue-label'), venueSource)
    this.machine = new DrawMachine(this.root, { speed: clock.speed })
    this.buildBoard()
    hub.subscribe((m) => this.on(m))
  }

  private $<T extends HTMLElement = HTMLElement>(selector: string): T {
    return q<T>(this.root, selector)
  }

  private on(m: Msg): void {
    switch (m.type) {
      case 'snapshot':
        return this.onSnapshot(m)
      case 'joined': {
        const count = this.root.querySelector('.rcp-count b')
        if (count) count.textContent = fmt(m.count)
        // デモの案内（スマホ枠の「参加する」）は、参加したら消す
        this.root.querySelector('.rcp-join')?.classList.toggle('done', m.meJoined)
        // 本番は、始まったあとにも人が入ってくる（デモの HUD は、はじめから全員の数）
        if (this.live) this.$('[data-k="size"]').textContent = fmt(m.count)
        return
      }
      case 'finalBall':
        this.hideOverlay()
        this.setScene('final')
        this.eventOn(m.durationMs)
        void playFinalBall(this.root, { speed: this.clock.speed, prizesLeft: m.prizesLeft })
        return
      case 'drawScheduled':
        return this.onScheduled(m)
      case 'numberRevealed':
        return this.onRevealed(m)
      case 'bulkDrawn':
        m.numbers.forEach((n) => this.drawn.add(n))
        this.last = m.numbers[m.numbers.length - 1]
        this.renderBoard()
        this.setTotals(m.totals)
        this.venue.refresh()
        return
      case 'idle':
        this.setTotals(m.totals)
        return
      case 'gameOver':
        return this.onGameOver(m)
    }
  }

  // ---- 受付・盤面 ----------------------------------------------------------

  private onSnapshot(m: MsgOf<'snapshot'>): void {
    this.cancelAll()
    this.resetSound()
    this.fx.clear()
    this.firstBingo = false
    this.eventOff()
    this.machine.setSpeed(this.clock.speed)
    this.machine.reset()
    this.drawn = new Set(m.drawn)
    this.last = 0
    this.scene = 'reception'
    // 本番では、つないだ時点の局面（live.phase）が付いてくる。デモの snapshot は、いつも受付
    const phase = (this.live && m.live?.phase) || 'reception'
    if (phase !== 'reception') return this.resume(m, phase)
    this.renderBoard()
    this.setTotals(m.totals)
    this.clearResult()
    this.venue.reset(m.size)
    bgm.play('reception')
    // 本番の受付: 参加用の QR と、いま参加している人数（デモ用の案内は出さない）
    const head = this.live
      ? `<div class="rcp-entry">${this.live.joinHtml}<div class="rcp-count"><span>参加</span><b>${fmt(m.live?.count ?? m.size)}</b><span>人</span></div></div>`
      : `<div class="rcp-count"><b>0</b> / ${fmt(m.size)} 人</div>
        <p class="rcp-join">スマホの「参加する」を押してね</p>`
    this.showOverlay(`
      <div class="${this.live ? 'rcp rcp-live' : 'rcp'}">
        <h2 class="st-head">受付中</h2>
        ${head}
        <div class="rcp-guide">
          <h3>スマホの色の見方</h3>
          <p>次の番号が <b>あなたのカード</b>にありそうなほど、スマホが 青 → 緑 → 赤 → 金に変わります（なかった、もあります）</p>
          <ol class="tier-guide">${tierGuide(MY_TIER_WORD, TIER_QUIET)}</ol>
          <p>色が出るのは <b>スマホだけ</b>。虹が出たら、ビンゴ確定！</p>
        </div>
      </div>`)
  }

  // 本番で、始まったあとにつないだ（つなぎ直した）: 受付の画面は出さず、盤と HUD をいまの状態にする。
  // 進行中だった演出は追いかけない（次のメッセージから普通に動く）
  private resume(m: MsgOf<'snapshot'>, phase: Phase): void {
    this.hideOverlay()
    this.last = m.drawn[m.drawn.length - 1] ?? 0
    this.renderBoard()
    this.clearResult()
    this.venue.reset(m.size)
    this.setTotals(m.totals) // ゲーム中なら、ここで BGM がいまの局面になる
    if (phase === 'done') {
      // 終わったあと: 終わりの画面を出す（ファンファーレは鳴らさない。BGM は締めの曲）
      this.setScene('cooldown')
      this.showOverlay(finHtml(m.totals))
    }
  }

  private buildBoard(): void {
    this.$('.st-board').innerHTML = LETTERS.map(
      (letter, r) =>
        `<div class="st-row"><div class="st-letter">${letter}</div>${Array.from({ length: 15 }, (_, i) => {
          const n = r * 15 + i + 1
          return `<div class="st-cell" data-n="${n}">${n}</div>`
        }).join('')}</div>`,
    ).join('')
  }

  private renderBoard(): void {
    this.root.querySelectorAll<HTMLElement>('.st-cell').forEach((cell) => {
      const n = Number(cell.dataset.n)
      cell.classList.toggle('on', this.drawn.has(n))
      cell.classList.toggle('last', n === this.last)
    })
  }

  private setTotals(t: Totals): void {
    const set = (k: string, v: string) => {
      this.$(`[data-k="${k}"]`).textContent = v
    }
    set('size', fmt(t.size))
    set('reach', fmt(t.reachHolders))
    set('bingo', fmt(t.winners))
    set('left', fmt(t.prizesLeft))
    set('of', `/ ${fmt(t.prizes)} 個`)
    set('hits', String(t.hitsLeft))
    // BGM は会場の局面で切り替える（序盤 → リーチ期 → ビンゴ期 → オーラス）
    if (t.phase === 'playing') {
      if (t.prizesLeft <= 3 && t.winners > 0) this.setScene('final')
      else if (t.winners > 0) this.setScene('bingo')
      else if (t.reachHolders >= t.size * 0.05) this.setScene('reach')
      else this.setScene('early')
    }
  }

  private setScene(scene: BgmScene): void {
    const order: BgmScene[] = ['reception', 'early', 'reach', 'bingo', 'final', 'cooldown']
    if (order.indexOf(scene) < order.indexOf(this.scene)) return // 局面は戻さない
    this.scene = scene
    bgm.play(scene)
  }

  // ---- 予告 -----------------------------------------------------------------

  // 「この 1 球で」の予告の間は、前の抽選のカード・結果・会場ビューを隠し、HUD と盤を暗くする
  // （終わった抽選の色と言葉が、予告の最中に見えると、意味がぶつかる）。ms の時間で戻す
  private eventOn(ms: number): void {
    this.root.classList.add('is-event')
    this.later(ms, () => this.eventOff())
  }

  private eventOff(): void {
    this.root.classList.remove('is-event')
  }

  // ---- 抽選 -----------------------------------------------------------------

  private onScheduled(m: MsgOf<'drawScheduled'>): void {
    this.hideOverlay()
    this.cancelAll()
    this.clearResult()
    this.eventOff()
    this.setScene('early')
    this.machine.setSpeed(this.clock.speed)
    this.machine.reset()
    this.machine.setPool(Array.from({ length: 75 }, (_, i) => i + 1).filter((n) => !this.drawn.has(n)))
    // 大画面は、どの回も同じ調子で回して番号を出す（期待度の色はスマホだけ）
    this.machine.start(m.beats, m.style)
  }

  private onRevealed(m: MsgOf<'numberRevealed'>): void {
    // 番号は、主役のカードが開いた瞬間（着地）に、右の欄・盤・会場ビューにも出す。先に脇で見せない。
    // カードの帯は、着地のあと結果の言葉に差し替える。着地の強さは結果で決める（ビンゴが出た・リーチが増えた・何もなし）
    let shown = false
    const show = () => {
      if (shown) return
      shown = true
      window.clearTimeout(this.resultTimer)
      this.showResult(m)
    }
    const power = m.newBingo > 0 ? 2 : m.newReach > 0 ? 1 : 0
    void this.machine.reveal(m.n, { onLand: show, result: resultWord(m), power })
    this.resultTimer = window.setTimeout(show, this.clock.scale(1500)) // 着地の合図が来なかったときの保険
    this.timers.push(this.resultTimer)
  }

  private showResult(m: MsgOf<'numberRevealed'>): void {
    this.drawn.add(m.n)
    this.last = m.n
    this.venue.reveal(m.n, m.totals.drawCount)
    this.renderBoard()
    this.setTotals(m.totals)
    this.$('.st-result').classList.add('on')
    this.$('.st-last b').textContent = m.label
    // 人数の数え上げは、番号を見せたあとに始める
    const dur = this.clock.scale(900)
    this.later(250, () => {
      countUp(this.$('[data-r="hits"]'), m.hits, dur)
      countUp(this.$('[data-r="reach"]'), m.newReach, dur, '+')
      countUp(this.$('[data-r="bingo"]'), m.newBingo, dur)
      this.$('.chip-bingo').classList.toggle('hot', m.newBingo > 0)
    })
    const list = this.$('.st-names')
    list.innerHTML = ''
    this.addNames(m.names)
    if (m.newBingo > m.names.length) list.append(h('li', 'more', `ほか ${fmt(m.newBingo - m.names.length)} 人`))
    this.fitNames()
    const wins = m.newBingo
    if (wins > 0) {
      this.later(600, () => {
        sfx.fanfare(wins >= 10 ? 'big' : wins >= 3 ? 'medium' : 'small')
        this.fx.speed = this.clock.speed
        this.fx.rain(Math.min(1000, 160 + 60 * wins), RAINBOW)
      })
      if (!this.firstBingo) {
        this.firstBingo = true
        this.setScene('bingo')
      }
    }
  }

  private addNames(names: Who[]): void {
    const list = this.$('.st-names')
    names.forEach((x, i) => {
      const li = h('li', x.isMe ? 'me' : '', `<span>${x.isMe ? 'あなた' : esc(x.name)}</span>`)
      li.style.animationDelay = `${this.clock.scale(400 + 150 * i)}ms`
      list.append(li)
    })
  }

  // 名前は会場がいちばん沸く情報なので、大きく出す。名前があるときは、会場ビュー（デモ用）の場所まで欄を広げる。
  // 3 人までは 1 列で特大、それより多ければ 2 列
  private fitNames(): void {
    const count = this.$('.st-names').children.length
    this.root.classList.toggle('has-names', count > 0)
    this.$('.st-names').classList.toggle('few', count > 0 && count <= 3)
  }

  private clearResult(): void {
    this.$('.st-result').classList.remove('on')
    this.$('.st-last b').textContent = '--'
    for (const k of ['hits', 'reach', 'bingo']) this.$(`[data-r="${k}"]`).textContent = ''
    this.$('.chip-bingo').classList.remove('hot')
    this.$('.st-names').innerHTML = ''
    this.fitNames()
  }

  // ---- 終わり ---------------------------------------------------------------

  // ビンゴした人が景品の数に届いた（または番号が尽きた）。ファンファーレのあと、BGM を締めの曲にする
  private onGameOver(m: MsgOf<'gameOver'>): void {
    this.setTotals(m.totals)
    this.showOverlay(finHtml(m.totals))
    sfx.fanfare('big')
    this.fx.rain(500, RAINBOW)
    this.later(4000, () => this.setScene('cooldown'))
  }

  // ---- 共通 -----------------------------------------------------------------

  private showOverlay(html: string): void {
    const ov = this.$('.st-overlay')
    ov.innerHTML = html
    ov.classList.add('on')
  }

  private hideOverlay(): void {
    this.$('.st-overlay').classList.remove('on')
  }

  private later(ms: number, fn: () => void): void {
    this.timers.push(window.setTimeout(fn, this.clock.scale(ms)))
  }

  private cancelAll(): void {
    this.timers.forEach((t) => window.clearTimeout(t))
    this.timers = []
  }

  // 新しいゲームで抽選の途中から抜けたとき、伸ばしていた音と下げていた BGM を戻す
  private resetSound(): void {
    sfx.silence()
    engine.duckBgm(1)
  }
}

// 終わりの画面（出したままにする）。景品が残ったまま番号が尽きたときは、そう書く
function finHtml(totals: Totals): string {
  return `
      <div class="fin">
        <h2 class="st-head">${totals.prizesLeft > 0 ? '番号が ぜんぶ出ました！' : '景品が ぜんぶ出ました！'}</h2>
        <div class="fin-stats"><span>出た番号 <b>${totals.drawCount}</b> 個</span><span>ビンゴ <b>${fmt(totals.winners)}</b> 人</span></div>
        <p>おつかれさまでした</p>
      </div>`
}

// 番号が出たあと、カードの帯に出す結果の言葉（会場で何が起きたか）
function resultWord(m: MsgOf<'numberRevealed'>): string {
  if (m.newBingo > 0) return `ビンゴ ${fmt(m.newBingo)} 人！`
  if (m.newReach > 0) return `リーチ +${fmt(m.newReach)} 人`
  return 'ビンゴなし'
}

// 会場ビュー: 仮想参加者全員のスマホを点で並べる（デモ専用。一人では見られない「会場が光る」様子を見る窓）
class Venue {
  private readonly ctx: CanvasRenderingContext2D
  private flashN = 0
  private flashDraw = 0
  private flashUntil = 0
  private spotUntil = 0
  private until = 0
  private raf = 0

  constructor(
    private readonly canvas: HTMLCanvasElement,
    private readonly label: HTMLElement,
    private readonly source: VenueSource,
  ) {
    this.ctx = canvas.getContext('2d')!
  }

  reset(size: number): void {
    const step = Math.max(1, Math.ceil(size / 1000))
    this.label.textContent = `会場のようす（デモ: ${fmt(size)} 人ぶん${step > 1 ? `・${step} 人に 1 人を表示` : ''}）`
    this.flashN = 0
    this.refresh()
  }

  reveal(n: number, drawNo: number): void {
    this.flashN = n
    this.flashDraw = drawNo
    this.flashUntil = performance.now() + 1500
    this.spotUntil = performance.now() + 5000
    this.run(5100)
  }

  refresh(): void {
    this.draw(performance.now())
  }

  private run(ms: number): void {
    this.until = Math.max(this.until, performance.now() + ms)
    if (!this.raf) this.raf = requestAnimationFrame((t) => this.loop(t))
  }

  private loop(t: number): void {
    this.draw(t)
    this.raf = t < this.until ? requestAnimationFrame((tt) => this.loop(tt)) : 0
  }

  private draw(t: number): void {
    const players = this.source()
    const { ctx, canvas } = this
    const W = canvas.width
    const H = canvas.height
    ctx.clearRect(0, 0, W, H)
    if (!players.length) return
    const step = Math.max(1, Math.ceil(players.length / 1000))
    const count = Math.ceil(players.length / step)
    const cols = Math.ceil(Math.sqrt((count * W) / H))
    const rows = Math.ceil(count / cols)
    const pitch = Math.min(W / cols, H / rows)
    const dot = Math.max(2, pitch * 0.7)
    const ox = (W - cols * pitch) / 2
    const oy = (H - rows * pitch) / 2
    const flash = t < this.flashUntil ? (this.flashUntil - t) / 1500 : 0
    const spot = t < this.spotUntil
    let k = 0
    for (let i = 0; i < players.length; i += step, k++) {
      const p = players[i]
      let color = '#1c2445'
      if (spot && p.bingoDraw === this.flashDraw) {
        color = `hsl(${(t / 6 + k * 13) % 360} 95% 65%)` // 今回ビンゴの人を虹色に（係員が見つける目印にもなる）
      } else if (flash > 0 && p.cells.includes(this.flashN)) {
        color = `rgba(245, 197, 66, ${0.35 + 0.65 * flash})`
      } else if (p.bingoDraw !== null) {
        color = '#8a6d1d'
      } else if (p.reach > 0) {
        color = '#5c2a20'
      }
      const x = ox + (k % cols) * pitch + (pitch - dot) / 2
      const y = oy + Math.floor(k / cols) * pitch + (pitch - dot) / 2
      ctx.fillStyle = color
      ctx.fillRect(x, y, dot, dot)
      if (p.isMe) {
        ctx.strokeStyle = '#ffffff'
        ctx.lineWidth = 2
        ctx.strokeRect(x - 2, y - 2, dot + 4, dot + 4)
      }
    }
  }
}
