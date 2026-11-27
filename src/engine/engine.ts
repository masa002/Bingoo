import { labelOf, waitingCells } from '../core/card'
import { CAN, Game, commitHash, dumpGame, restoreGame, type GameDump, type Player } from '../core/game'
import { fakeName } from '../core/names'
import { Rng } from '../core/rng'
import { drawTiming, personalTier, pickStyle, venueBeats, type MachineStyle, type PersonalOutcome } from '../core/show'
import type { LiveState, Msg, MsgOf, Phase, PhoneCommand, Totals, Who } from '../net/protocol'
import { MAX_PLAYERS, cleanSettings, type HostCommand, type LiveSettings, type PersonalDraw, type PublicState, type ResultRow } from '../net/wire'

// 本番の進行役（権威）。山札・判定・演出の計画・ビンゴした順の記録を、参加者の全員分まとめて受け持つ。
// デモの DemoAuthority（自分 1 人 + 仮想の参加者）と同じ決まりを、全員が本物の参加者でも動く形にしたもの。
//
// - 通信も保存も知らない。外の世界は EngineHost 越しに使う（Cloudflare では Durable Object が、試験では偽物が受け持つ）。
// - 待ち時間は「いまの段（step）と、次に進む時刻」として持つ。途中で止まっても、保存した状態から続きができる
//   （await で待たない。サーバーの入れ替えで処理が消えても、抽選が止まらないようにするため）。
// - 画面に配るメッセージは protocol.ts の Msg のまま。全員宛ての部分と、本人宛ての部分（人の番号 → 上書きする項目）に分けて出す。
// - リハーサル用に、仮想の参加者（bot）も入れられる

export interface Outbound {
  at: number // この時刻（サーバーの時計）に画面へ渡す
  to: 'all' | 'players' | 'crew' | 'host' // all: 参加者と大画面と主催。crew: 大画面と主催
  msg: Msg | null // 全員宛ての部分（null なら、本人宛てだけ）
  personal?: Map<number, Record<string, unknown>> // 人の番号 → 本人宛ての部分
}

export interface EngineHost {
  now(): number
  // 次に onAlarm を呼んでほしい時刻（null なら、もう呼ばなくてよい）
  setAlarm(at: number | null): void
  emit(out: Outbound): void
  // 外から推測できない文字列（シードに使う）
  secret(): string
}

const OUTCOME: readonly PersonalOutcome[] = ['none', 'hit', 'reach', 'bingo']
// 保存する形の版。2026-11-27 に単純なビンゴにしたときに 2 にした（1 は景品パックなどがあったころの形で、もう戻せない）
const DUMP_VERSION = 2

type Step =
  | { k: 'idle' } // 主催の「次へ」を待っている
  | { k: 'auto'; until: number } // 自動進行の、次の抽選までの間
  | { k: 'finalBall'; until: number; n: number } // 「この 1 球で終わり」を見せている間
  | { k: 'spin'; until: number; n: number; resultMs: number }
  | { k: 'result'; until: number } // 番号が出て、結果を見せている間

export interface EngineDump {
  v: 2
  settings: LiveSettings
  game: GameDump // players は空（参加者の表は別に保存する）
  rng: number[]
  phase: Phase
  auto: boolean
  step: Step
  styles: MachineStyle[]
  deckHash: string
  roster: number
}

// 参加者の表の 1 行（保存用）
export interface Seat {
  name: string
  cardNo: number
  bot: boolean
}

export class Engine {
  game!: Game
  settings!: LiveSettings
  phase: Phase = 'reception'
  deckHash = ''
  // 配り直し（reset）のたびに増える。保存する側が「参加者の表を丸ごと書き直す」合図に使う
  roster = 0

  private rng!: Rng
  private step: Step = { k: 'idle' }
  private auto = false
  private readonly bots = new Set<number>()
  private styles: MachineStyle[] = []

  // 保存しないもの（止まって消えても困らない）
  private t = 0 // いま処理している出来事の時刻
  private connected = 0
  private joinedDue: number | null = null
  private hostDue: number | null = null
  private lastHost = ''
  private lastStep = ''
  private totalsKey = ''
  private totalsCache: Totals | null = null

  private constructor(
    private readonly host: EngineHost,
    private readonly lead: number,
  ) {}

  // ---- 作る・戻す・保存する -------------------------------------------------

  static async create(host: EngineHost, lead: number, settings: LiveSettings): Promise<Engine> {
    const e = new Engine(host, lead)
    await e.deal(settings, [])
    return e
  }

  // 保存した状態から戻す。前の版で保存した状態（v が違う）は戻せないので null（呼ぶ側が、そのゲームを断る）
  static restore(host: EngineHost, lead: number, d: EngineDump, seats: readonly Seat[]): Engine | null {
    if (d?.v !== DUMP_VERSION) return null
    const e = new Engine(host, lead)
    e.settings = d.settings
    e.game = restoreGame({ ...d.game, players: seats.map((s) => ({ name: s.name, cardNo: s.cardNo })) })
    seats.forEach((s, i) => s.bot && e.bots.add(i))
    e.rng = Rng.restore(d.rng)
    e.phase = d.phase
    e.auto = d.auto
    e.step = d.step
    e.styles = d.styles
    e.deckHash = d.deckHash
    e.roster = d.roster
    e.arm()
    return e
  }

  dump(): EngineDump {
    return {
      v: DUMP_VERSION,
      settings: this.settings,
      game: { ...dumpGame(this.game), players: [] },
      rng: this.rng.state(),
      phase: this.phase,
      auto: this.auto,
      step: this.step,
      styles: this.styles,
      deckHash: this.deckHash,
      roster: this.roster,
    }
  }

  // 参加者の表（from 番から後ろ）
  seats(from = 0): Seat[] {
    return this.game.players.slice(from).map((p) => ({ name: p.name, cardNo: p.cardNo, bot: this.bots.has(p.idx) }))
  }

  // カードと山札を配る（最初と、やり直しのとき）。参加者は、同じ番号のまま座り直す
  private async deal(settings: LiveSettings, seats: readonly Seat[]): Promise<void> {
    const secret = this.host.secret()
    this.settings = settings
    this.game = new Game({ seed: this.host.secret().slice(0, 12), deckSeed: secret, size: 0 }, () => '')
    this.bots.clear()
    seats.forEach((s, i) => {
      this.game.addPlayer(s.name)
      if (s.bot) this.bots.add(i)
    })
    this.rng = new Rng(`${secret}/show`)
    this.phase = 'reception'
    this.step = { k: 'idle' }
    this.styles = []
    this.roster++
    this.deckHash = await commitHash(this.game.deck, `${secret}/salt`)
  }

  // ---- 外から呼ぶ入口 -------------------------------------------------------
  // どの入口も、終わったら保存する側が dump() を保存する（presence は保存しなくてよい）

  // 参加する。表示名は、呼ぶ側で整えてから渡す。入れないときは、理由（人に見せる文）を返す
  join(name: string, bot = false): { idx: number; cardNo: number } | { error: string } {
    this.t = this.host.now()
    if (this.phase !== 'reception' && this.phase !== 'playing') return { error: 'このゲームは、もう参加を締め切りました' }
    if (this.game.size >= MAX_PLAYERS) return { error: '満員です。これ以上は参加できません' }
    const p = this.game.addPlayer(name)
    if (!p) return { error: 'ゲームが終わりに近いため、いまからは参加できません' }
    if (bot) this.bots.add(p.idx)
    // 参加の人数は、まとめて 1 秒に 1 回だけ配る（1 人ごとに全員へ配ると、人数の 2 乗の通信になる）
    this.joinedDue ??= this.t + 1000
    this.hostDue ??= this.t + 1000
    this.arm()
    return { idx: p.idx, cardNo: p.cardNo }
  }

  // つないだ（つなぎ直した）端末に渡す、いまの状態。idx が null なら、大画面・主催用
  snapshot(idx: number | null): MsgOf<'snapshot'> {
    const g = this.game
    const p = idx === null ? null : g.players[idx]
    const { rank, ties } = p ? g.rankOf(p.idx) : { rank: 0, ties: 0 }
    const live: LiveState = { count: g.size, mask: p?.mask ?? 0, rank, ties, phase: this.phase }
    return {
      type: 'snapshot',
      seed: g.seed,
      size: g.size,
      me: p ? { idx: p.idx, cardNo: p.cardNo, name: p.name } : { idx: -1, cardNo: 0, name: '' },
      drawn: [...g.drawn],
      deckHash: this.deckHash,
      totals: this.totals(),
      live,
    }
  }

  // totp（認証アプリが要るか）は、Engine の外で持っているので、呼ぶ側が足す
  publicState(code: string): Omit<PublicState, 'totp'> {
    return {
      code,
      phase: this.phase,
      players: this.game.size,
      drawn: [...this.game.drawn],
      canJoin: (this.phase === 'reception' || this.phase === 'playing') && this.game.size < MAX_PLAYERS,
    }
  }

  hostState(): MsgOf<'host'> {
    const s = this.step
    return {
      type: 'host',
      phase: this.phase,
      busy: s.k !== 'idle' && s.k !== 'auto',
      step: this.stepKey(),
      auto: this.auto,
      players: this.game.size,
      bots: this.bots.size,
      connected: this.connected,
      drawCount: this.game.drawCount,
      deckHash: this.deckHash,
      settings: this.settings,
    }
  }

  // 進行の位置（主催の画面に host の step として送り、「次へ」に from として付けて返してもらう）。
  // 押したあとで位置が変わっていたら（ほかの主催が先に押した）、その「次へ」は捨てる。
  // 同じ段でも、抽選の回数と、配り直しの数（roster）で区別する（前の回の「次へ」が、あとから届いても効かないように）。
  // 自動進行の、次の抽選までの間（auto）は、待っている（idle）のと同じに数える（自動進行を切りかえただけで、押した「次へ」を捨てないように）
  private stepKey(): string {
    const k = this.step.k === 'auto' ? 'idle' : this.step.k
    return `${this.phase}:${k}:${this.game.drawCount}:${this.roster}`
  }

  // ビンゴした人の一覧（ビンゴした順。景品は会場で渡す）
  results(): ResultRow[] {
    const g = this.game
    return g.winners.map((idx) => {
      const p = g.players[idx]
      const drawNo = p.bingoDraw!
      return { rank: g.rankOf(idx).rank, name: p.name, cardNo: p.cardNo, drawNo, label: labelOf(g.drawn[drawNo - 1]), bot: this.bots.has(idx) }
    })
  }

  isBot(idx: number): boolean {
    return this.bots.has(idx)
  }

  // 時刻が来た
  onAlarm(): void {
    const now = this.host.now()
    this.t = now
    if (this.joinedDue !== null && this.joinedDue <= now) {
      this.joinedDue = null
      this.send({ type: 'joined', count: this.game.size, meJoined: false })
    }
    if (this.hostDue !== null && this.hostDue <= now) this.hostDue = null
    for (let guard = 0; guard < 64; guard++) {
      const s = this.step
      if (!('until' in s) || s.until > now) break
      // 予定の時刻を基準にして、次の時刻を決める（起こされるのが少し遅れても、全体はずれていかない）。
      // 大きく遅れたとき（サーバーが止まっていた）は、いまの時刻から続ける
      this.t = now - s.until <= 1500 ? s.until : now
      this.onDue(s)
    }
    this.done()
  }

  // 主催の操作
  async command(cmd: HostCommand): Promise<void> {
    this.t = this.host.now()
    let resend = false
    switch (cmd.type) {
      case 'next':
        // 押した画面が見ていた位置（from）と、いまの位置が違う: ほかの主催が先に押して、もう進んでいる。
        // この「次へ」は捨てて、いまの状態を主催に送り直す（押した画面が、古い位置のまま取り残されないように）
        if (cmd.from !== undefined && cmd.from !== this.stepKey()) resend = true
        else this.next()
        break
      case 'auto':
        this.auto = cmd.on
        // 入れたときに、待っている次の抽選を進める（ゲームを始めるのは、主催が自分で押す）
        if (cmd.on && this.step.k === 'idle' && this.phase === 'playing') this.next()
        break
      case 'bots': {
        if (this.phase !== 'reception') {
          this.notice('仮想の参加者を足せるのは、受付中だけです')
          break
        }
        const nameRng = new Rng(`bots/${this.game.size}`)
        const count = Math.max(0, Math.min(Math.round(cmd.count), MAX_PLAYERS - this.game.size))
        for (let i = 0; i < count; i++) this.join(fakeName(nameRng), true)
        break
      }
      case 'reset': {
        const s = cmd.settings === undefined ? this.settings : cleanSettings(cmd.settings)
        if (!s) {
          this.notice('景品の数が正しくありません。やり直していません')
          break
        }
        await this.deal(s, this.seats())
        this.t = this.host.now()
        const personal = new Map<number, Record<string, unknown>>()
        for (const p of this.game.players) {
          if (this.bots.has(p.idx)) continue
          const snap = this.snapshot(p.idx)
          personal.set(p.idx, { me: snap.me, live: snap.live })
        }
        this.send(this.snapshot(null), personal)
        break
      }
    }
    this.done(resend)
  }

  // 参加者の操作。単純なビンゴでは、参加者の操作で変わるものはない（join は、受け口が数えるためだけのもの）。
  // 何か変わったら true を返す決まり（保存する側は、false なら書かない）なので、いつも false
  player(_idx: number, _cmd: PhoneCommand): boolean {
    return false
  }

  // いまつながっている端末の数（主催の画面に出すだけ。保存しなくてよい）
  presence(connected: number): void {
    if (connected === this.connected) return
    this.connected = connected
    this.hostDue ??= this.host.now() + 1000
    this.arm()
  }

  // ---- 進行 -----------------------------------------------------------------

  // 入口の終わりに呼ぶ: 主催の画面を更新して、次に起こしてもらう時刻を決める。
  // 参加・接続の数だけの変化は 1 秒に 1 回にまとめる（hostDue）。進行の位置が変わったときは、すぐ送る（主催の「次へ」の from が古くならないように）。
  // force: 変わっていなくても送る（捨てた「次へ」を押した画面に、いまの位置を知らせ直す）
  private done(force = false): void {
    if (force || this.hostDue === null || this.stepKey() !== this.lastStep) {
      const state = this.hostState()
      const text = JSON.stringify(state)
      if (force || text !== this.lastHost) {
        this.lastHost = text
        this.lastStep = state.step
        this.host.emit({ at: this.host.now(), to: 'host', msg: state })
      }
    }
    this.arm()
  }

  private arm(): void {
    const s = this.step
    const times = [this.joinedDue, this.hostDue, 'until' in s ? s.until : null].filter((x): x is number => x !== null)
    this.host.setAlarm(times.length ? Math.min(...times) : null)
  }

  private send(msg: Msg | null, personal?: Map<number, Record<string, unknown>>, to: Outbound['to'] = 'all'): void {
    this.host.emit({ at: this.t + this.lead, to, msg, personal: personal?.size ? personal : undefined })
  }

  private notice(text: string): void {
    this.host.emit({ at: this.host.now(), to: 'host', msg: { type: 'notice', text } })
  }

  private who(idx: number): Who {
    return { name: this.game.players[idx].name, isMe: false, idx }
  }

  // 本物の参加者（仮想でない人）
  private humans(): Player[] {
    return this.bots.size ? this.game.players.filter((p) => !this.bots.has(p.idx)) : this.game.players
  }

  // 景品の残り（景品の数 − ビンゴした人数。0 より小さくはしない）
  private prizesLeft(): number {
    return Math.max(0, this.settings.prizes - this.game.winners.length)
  }

  // 主催の「次へ」。受付中はゲームを始めて、ゲーム中は次の番号を引く
  private next(): void {
    const s = this.step
    if (s.k !== 'idle' && s.k !== 'auto') return
    if (this.phase === 'done') return
    const g = this.game
    if (this.phase === 'reception') {
      if (g.size === 0) return this.notice('まだだれも参加していません')
      this.phase = 'playing'
      // 締め切る前に参加した人数を、最後にもう一度そろえる
      this.joinedDue = null
      this.send({ type: 'joined', count: g.size, meJoined: false })
    }
    this.startDraw()
  }

  // 1 回の抽選が終わった。ビンゴした人が景品の数に届いたか、番号が尽きたら、ゲームは終わり
  private endDraw(): void {
    if (this.prizesLeft() === 0 || this.game.remaining().length === 0) {
      this.phase = 'done'
      this.send({ type: 'gameOver', totals: this.totals() })
      this.step = { k: 'idle' }
      return
    }
    this.send({ type: 'idle', totals: this.totals() })
    this.step = this.auto ? { k: 'auto', until: this.t + 1200 } : { k: 'idle' }
  }

  private onDue(s: Step): void {
    switch (s.k) {
      case 'idle':
        return
      case 'auto':
        if (this.auto && this.phase === 'playing') this.startDraw()
        else this.step = { k: 'idle' }
        return
      case 'finalBall':
        return this.spin(s.n)
      case 'spin':
        return this.reveal(s)
      case 'result':
        return this.endDraw()
    }
  }

  // ---- 抽選 -----------------------------------------------------------------

  private startDraw(): void {
    const n = this.game.nextInDeck()!
    const left = this.prizesLeft()
    // この 1 球で、ビンゴした人が景品の数に届くなら、先に知らせる（これは事実の知らせ。期待度の予告ではない）
    if (left > 0 && this.game.preview(n).newBingo >= left) {
      this.send({ type: 'finalBall', prizesLeft: left, durationMs: 3800 })
      this.step = { k: 'finalBall', until: this.t + 3800, n }
      return
    }
    this.spin(n)
  }

  private spin(n: number): void {
    const g = this.game
    const imp = g.preview(n)
    const style = pickStyle(this.styles, () => this.rng.next())
    this.styles = [...this.styles.slice(-3), style]
    const tm = drawTiming(g.size, imp.newBingo > 0)
    // 期待度（色）はスマホだけ。その番号が、その人のカードにとって何を意味するかで決める。
    // いまのカードで起こりうること（can）の中からだけ選ぶ（カードは本人に見えているので、リーチでない人に金を出すと、うそだと分かる）
    const out = g.outcomes(n)
    const can = g.possible()
    const personal = new Map<number, Record<string, unknown>>()
    for (const p of this.humans()) {
      const c = can[p.idx]
      const tier = personalTier(OUTCOME[out[p.idx]], { hit: (c & CAN.hit) !== 0, reach: (c & CAN.reach) !== 0, bingo: (c & CAN.bingo) !== 0 }, this.rng)
      const mine: PersonalDraw = { tier, waiting: this.waitingOf(p), k: this.rng.int(0x7fffffff) }
      personal.set(p.idx, { personal: mine })
    }
    // 番号は、大画面でも全員のスマホでも同じ瞬間に出る（公開のメッセージで初めて送る。先には送らない）
    this.send({ type: 'drawScheduled', drawNo: g.drawCount + 1, style, revealAt: tm.reveal, beats: venueBeats(tm.reveal), personal: { tier: 0, waiting: [], beats: [] } }, personal)
    this.step = { k: 'spin', until: this.t + tm.reveal, n, resultMs: tm.result }
  }

  private reveal(s: Extract<Step, { k: 'spin' }>): void {
    const g = this.game
    const result = g.apply(s.n)
    this.send({
      type: 'numberRevealed',
      drawNo: g.drawCount,
      n: s.n,
      label: labelOf(s.n),
      hits: result.hits,
      newReach: result.newReach,
      moreReach: result.moreReach,
      newBingo: result.newBingo,
      rank: result.bingoIdx.length ? g.rankOf(result.bingoIdx[0]).rank : 0,
      names: result.bingoIdx.slice(0, 12).map((i) => this.who(i)),
      totals: this.totals(),
      resultMs: s.resultMs,
    })
    this.step = { k: 'result', until: this.t + s.resultMs }
  }

  private waitingOf(p: Player): string[] {
    return p.bingoDraw === null ? waitingCells(p.mask).map((c) => labelOf(p.cells[c])) : []
  }

  // ---- 集計 -----------------------------------------------------------------

  totals(): Totals {
    const g = this.game
    const key = [g.drawCount, g.size, g.winners.length, this.phase, this.roster].join('/')
    if (key !== this.totalsKey || !this.totalsCache) {
      const all = g.previewAll()
      this.totalsKey = key
      this.totalsCache = {
        size: g.size,
        reachHolders: g.reachHolders(),
        winners: g.winners.length,
        prizes: this.settings.prizes,
        prizesLeft: this.prizesLeft(),
        remaining: all.length,
        hitsLeft: all.filter((i) => i.newBingo > 0).length,
        drawCount: g.drawCount,
        tampered: false,
        phase: this.phase,
      }
    }
    return this.totalsCache
  }
}
