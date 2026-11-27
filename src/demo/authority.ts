import { LINES, labelOf, popcount, waitingCells } from '../core/card'
import { Game, commitHash, type Impact } from '../core/game'
import { fakeName } from '../core/names'
import { Rng } from '../core/rng'
import {
  TIER_NAME,
  allowedPersonal,
  drawTiming,
  personalBeats,
  personalTier,
  pickStyle,
  venueBeats,
  type MachineStyle,
  type PersonalOutcome,
  type Possible,
  type Tier,
} from '../core/show'
import type { LocalHub } from '../net/hub'
import type { Phase, PhoneCommand, Totals } from '../net/protocol'
import type { Clock } from './clock'

export interface Settings {
  seed: string
  size: number
  prizes: number // 景品の数。ビンゴした人がこの数に届いたら、ゲームは終わり
}

// デモの権威。本番ではサーバーが同じ役をする（山札・判定・演出計画・ビンゴした順番の記録）。
// 画面はこのクラスを直接見ず、hub に流れるメッセージだけで動く（操作パネルだけは例外）
export class DemoAuthority {
  game!: Game
  settings!: Settings
  deckHash = ''
  auto = false
  busy = false
  phase: Phase = 'reception'
  forcedNumber: number | null = null
  forcedTier: Tier | null = null // 自分のスマホの段階の指定（操作パネル）
  onChange: () => void = () => {}

  private rng!: Rng
  private joined = false
  private botsJoined = 0
  private tampered = false
  private generation = 0
  private tierNote = '' // スマホの色の指定を通せなかったときの知らせ
  private styles: MachineStyle[] = [] // 最近の抽選機の型（同じ型を 3 回続けない）

  constructor(
    private readonly hub: LocalHub,
    private readonly clock: Clock,
  ) {}

  async newGame(settings: Settings): Promise<void> {
    const gen = ++this.generation
    this.settings = settings
    this.game = new Game(settings, fakeName)
    this.rng = new Rng(`${settings.seed}/show`)
    this.busy = false
    this.phase = 'reception'
    this.joined = false
    this.botsJoined = 0
    this.tampered = false
    this.forcedNumber = null
    this.forcedTier = null
    this.tierNote = ''
    this.styles = []
    this.deckHash = await commitHash(this.game.deck, `${settings.seed}/salt`)
    if (gen !== this.generation) return
    const g = this.game
    this.hub.publish({
      type: 'snapshot',
      seed: settings.seed,
      size: g.size,
      me: { idx: 0, cardNo: g.me.cardNo, name: g.me.name },
      drawn: [],
      deckHash: this.deckHash,
      totals: this.totals(),
    })
    this.onChange()
    // 仮想参加者が受付に来る
    const bots = g.size - 1
    for (let i = 1; i <= 20; i++) {
      await this.clock.wait(100)
      if (gen !== this.generation) return
      this.botsJoined = Math.round((bots * i) / 20)
      this.publishJoined()
    }
  }

  command(cmd: PhoneCommand): void {
    if (cmd.type === 'join') this.join()
  }

  // デモの操作で抽選順を変えた（主催コンソールに出す）
  get isTampered(): boolean {
    return this.tampered
  }

  // 主催の「次へ」。受付中なら締め切って最初の抽選、ゲーム中は次の抽選
  async next(): Promise<void> {
    if (!this.game || this.busy || this.phase === 'done') return
    const gen = this.generation
    const g = this.game
    if (!g.remaining().length) return
    this.busy = true
    if (!this.joined) this.join()
    this.phase = 'playing'
    this.botsJoined = g.size - 1
    this.onChange()

    await this.draw(gen)
    if (gen !== this.generation) return

    this.busy = false
    // phase は draw() の中で 'done' に変わりうる（型の絞り込みを外すため Phase として読む）
    if ((this.phase as Phase) === 'done') {
      this.hub.publish({ type: 'gameOver', totals: this.totals() })
    } else {
      this.hub.publish({ type: 'idle', totals: this.totals() })
    }
    this.onChange()
    if (this.auto && this.phase === 'playing') {
      await this.clock.wait(1200)
      if (gen === this.generation && this.auto) void this.next()
    }
  }

  // ---- 抽選 -----------------------------------------------------------------

  private async draw(gen: number): Promise<void> {
    const g = this.game
    const all = g.previewAll()
    const prizesLeft = this.prizesLeft()
    const deckNext = g.nextInDeck()!
    // 指定した番号が、そのあと早送りなどで出てしまっていたら、山札のとおりに出す
    const imp = all.find((i) => i.n === this.forcedNumber) ?? all.find((i) => i.n === deckNext)!
    if (imp.n !== deckNext) this.tampered = true
    // この 1 球で、ビンゴした人が景品の数に届く（ゲームが終わる）なら、先に知らせる（これは事実の知らせ。期待度の予告ではない）
    const final = prizesLeft > 0 && imp.newBingo >= prizesLeft
    if (final) {
      this.hub.publish({ type: 'finalBall', prizesLeft, durationMs: 3800 })
      await this.clock.wait(3800)
      if (gen !== this.generation) return
    }
    const style = pickStyle(this.styles, () => this.rng.next())
    this.styles = [...this.styles.slice(-3), style]
    const t = drawTiming(g.size, imp.newBingo > 0)
    // 期待度（色）はスマホだけ。大画面は、どの回も同じ調子で回して番号を出す
    const tier = this.myTier(imp, all)
    const personal = { tier, waiting: this.myWaiting(), beats: personalBeats(tier, t.reveal, this.rng) }
    this.forcedNumber = null
    this.forcedTier = null
    const drawNo = g.drawCount + 1
    // 番号は、大画面でも全員のスマホでも同じ瞬間に出る（スマホに先に渡さない）
    this.hub.publish({ type: 'drawScheduled', drawNo, style, revealAt: t.reveal, beats: venueBeats(t.reveal), personal })
    // 操作パネルへの知らせは、抽選が始まってから出す（始まるときに、前の知らせを消しているため）
    if (this.tierNote) this.say(this.tierNote)
    this.tierNote = ''
    await this.clock.wait(t.reveal)
    if (gen !== this.generation) return

    const result = g.apply(imp.n)
    // 同じ番号でそろった人は、同じ順番
    const rank = result.newBingo > 0 ? g.rankOf(result.bingoIdx[0]).rank : 0
    const names = result.bingoIdx.slice(0, 12).map((i) => ({ name: g.players[i].name, isMe: g.players[i].isMe }))
    if (result.me.bingo && !names.some((x) => x.isMe)) names[names.length - 1] = { name: g.me.name, isMe: true }
    this.hub.publish({
      type: 'numberRevealed',
      drawNo,
      n: imp.n,
      label: labelOf(imp.n),
      hits: result.hits,
      newReach: result.newReach,
      moreReach: result.moreReach,
      newBingo: result.newBingo,
      rank,
      names,
      totals: this.totals(),
      resultMs: t.result,
    })
    await this.clock.wait(t.result)
    if (gen !== this.generation) return
    // ビンゴした人が景品の数に届いたら（同じ番号で超えた人も全員記録したまま）、または番号が尽きたら、ゲームは終わり
    if (g.winners.length >= this.settings.prizes || g.remaining().length === 0) this.phase = 'done'
  }

  // 自分のスマホに出す段階。いまのカードで起こりうること（can）の中からだけ選ぶ
  // （カードは本人に見えているので、リーチでない人に金を出すと、うそだと分かる）
  private myTier(imp: Impact, all: Impact[]): Tier {
    const outs = new Set(all.map((i) => this.myOutcome(i)))
    const can: Possible = { hit: outs.has('hit') || outs.has('reach') || outs.has('bingo'), reach: outs.has('reach'), bingo: outs.has('bingo') }
    const outcome = this.myOutcome(imp)
    const wanted = this.forcedTier
    if (wanted !== null) {
      // 操作パネルの指定も、うそにならないときだけ通す（虹は、本当にビンゴになる番号のときだけ）
      if (allowedPersonal(can).includes(wanted) && (wanted !== 4 || outcome === 'bingo')) return wanted
      const why =
        wanted === 4
          ? 'あなたがビンゴになる番号のときだけです（「次でビンゴ」と一緒に使ってください）'
          : wanted === 3
            ? 'あなたがリーチのときだけです（「リーチにする」のあとで使ってください）'
            : 'いまのあなたのカードでは出せません'
      this.tierNote = `スマホの${TIER_NAME[wanted]}は、${why}。自動で選びました`
    }
    return personalTier(outcome, can, this.rng)
  }

  // 自分にとっての次の番号の意味
  private myOutcome(imp: Impact): PersonalOutcome {
    if (imp.me.bingo) return 'bingo'
    if (imp.me.reach) return 'reach'
    return imp.me.hit && this.game.me.bingoDraw === null ? 'hit' : 'none'
  }

  private myWaiting(): string[] {
    const me = this.game.me
    return me.bingoDraw === null ? waitingCells(me.mask).map((c) => labelOf(me.cells[c])) : []
  }

  private prizesLeft(): number {
    return Math.max(0, this.settings.prizes - this.game.winners.length)
  }

  // ---- 操作パネル（デモ専用）から使う --------------------------------------

  setForcedNumber(n: number | null): void {
    this.forcedNumber = n
    this.onChange()
  }

  // 次の抽選で、自分のスマホに出す段階を指定する
  setForcedTier(t: Tier | null): void {
    this.forcedTier = t
    this.onChange()
  }

  // 静かに N 回進める。ビンゴが出る回は演出で見せたいので、その手前で止める
  fastForward(k: number): void {
    if (this.busy || this.phase === 'done') return
    const g = this.game
    const numbers: number[] = []
    for (let i = 0; i < k; i++) {
      const n = g.nextInDeck()
      if (n === undefined) break
      if (g.preview(n).newBingo > 0) {
        this.say('次の番号でビンゴが出るので、その手前で止めました')
        break
      }
      g.apply(n)
      numbers.push(n)
    }
    this.publishBulk(numbers)
  }

  meHitNext(): void {
    const g = this.game
    const n = g.me.cells.find((x) => x && !g.isDrawn(x))
    if (n) {
      this.forcedNumber = n
      this.say(`次は ${labelOf(n)}（あなたのカードにある番号）を出します`)
    }
    this.onChange()
  }

  // 自分のカードで一番そろっているラインの番号を、静かに出してリーチにする
  meToReach(): void {
    if (this.busy || this.phase !== 'playing') return this.say('抽選が始まってから使えます（「次へ」を 1 回押してください）')
    const g = this.game
    const me = g.me
    if (me.bingoDraw !== null) return this.say('あなたはもう上がっています')
    const numbers: number[] = []
    for (let guard = 0; guard < 12 && me.reach === 0; guard++) {
      const n = this.numbersForMe().find((x) => g.preview(x).newBingo === 0)
      if (n === undefined) break
      g.apply(n)
      numbers.push(n)
    }
    if (numbers.length) this.tampered = true
    if (me.reach === 0) this.say('ほかの人がビンゴになる番号しか残っていないため、リーチまで進められませんでした')
    this.publishBulk(numbers)
  }

  meBingoNext(): void {
    const me = this.game.me
    if (me.bingoDraw !== null) return this.say('あなたはもう上がっています')
    const cells = waitingCells(me.mask)
    if (!cells.length) return this.say('まだリーチではありません。先に「リーチにする」を押してください')
    this.forcedNumber = me.cells[cells[0]]
    this.say(`次は ${labelOf(this.forcedNumber)}（あなたのビンゴ番号）を出します`)
    this.onChange()
  }

  private numbersForMe(): number[] {
    const g = this.game
    const me = g.me
    const scored: { n: number; score: number }[] = []
    for (const line of LINES) {
      const have = popcount(me.mask & line)
      if (have >= 5) continue
      for (let cell = 0; cell < 25; cell++) {
        if (line & (1 << cell) && !(me.mask & (1 << cell))) scored.push({ n: me.cells[cell], score: have })
      }
    }
    scored.sort((a, b) => b.score - a.score)
    return [...new Set(scored.map((s) => s.n))].filter((n) => !g.isDrawn(n))
  }

  previewAll(): Impact[] {
    return this.game ? this.game.previewAll() : []
  }

  // ---- 配信 ---------------------------------------------------------------

  private join(): void {
    if (this.joined || !this.game) return
    this.joined = true
    this.publishJoined()
  }

  private publishBulk(numbers: number[]): void {
    if (numbers.length) this.hub.publish({ type: 'bulkDrawn', numbers, totals: this.totals() })
    this.onChange()
  }

  private publishJoined(): void {
    this.hub.publish({ type: 'joined', count: this.botsJoined + (this.joined ? 1 : 0), meJoined: this.joined })
  }

  private say(text: string): void {
    this.hub.publish({ type: 'notice', text })
  }

  totals(): Totals {
    const g = this.game
    const all = g.previewAll()
    return {
      size: g.size,
      reachHolders: g.reachHolders(),
      winners: g.winners.length,
      prizes: this.settings.prizes,
      prizesLeft: this.prizesLeft(),
      remaining: all.length,
      hitsLeft: all.filter((i) => i.newBingo > 0).length,
      drawCount: g.drawCount,
      tampered: this.tampered,
      phase: this.phase,
    }
  }
}
