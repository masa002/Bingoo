import { engine, sfx } from '../audio'
import { FREE_MASK, bingoCells, deriveCard, labelOf, lineState, waitingCells } from '../core/card'
import { MY_TIER_WORD, TIER_QUIET } from '../core/show'
import type { Clock } from '../demo/clock'
import { playBingo, playReach, type AoriOutcome } from '../fx/phone/aori'
import { CardView } from '../fx/phone/card'
import { HandSpin } from '../fx/phone/spin'
import { numHtml } from '../fx/phone/ball'
import type { LocalHub } from '../net/hub'
import type { LiveState, Msg, MsgOf, PhoneCommand, Totals, Who } from '../net/protocol'
import { esc, fit, fmt, h, q, replay, tierGuide } from './dom'

// 参加者のスマホ（390×844 で組んで縮小表示する）。カード・手元の抽選演出・リーチとビンゴの演出は fx/phone/ の部品。
// 自分のカードはシードとカード番号から手元で作り、届いた番号で自分で塗る（本番と同じ）。
// 抽選は大画面と同じ拍で溜め、番号は大画面と同時に開く。熱さだけを自分のカードに合わせる。
// 景品はアプリでは決めない（会場で渡す）。ビンゴしたら、順番とカードの No. を出したままにして、会場でこの画面を見せてもらう。
//
// 画面の並び（上から）: 名前と番号・右上のボタン → リーチの帯 → カード → 出た番号（いまの番号と、これまでの番号）→ 知らせ →
// ビンゴの結果 → 会場のようす（いちばん下）。カードの位置（y 約 112〜518）は演出の部品が前提にしているので動かさない。
// 番号は、どこでも「列の文字の玉 ＋ 数字」（fx/phone/ball.ts の numHtml）で見せる。
//
// 会場のようす: 大画面に出ていること（ビンゴした人・景品の残りなど）を、
// 大画面が見えない人（オンラインで参加する人）のために、いちばん下に控えめに出す（主役は自分のカードと手元の演出）。
// 出すのは、大画面と同じ瞬間か、それより後。番号の結果は、自分の結果（あおり → 着地 → スタンプ）が終わってから

const PHONE_HTML = `
<div class="ph-status"><span class="ph-time">9:41</span><span>●●● 100%</span></div>
<div class="ph-head">
  <div class="ph-who"><b class="ph-name">あなた</b><small class="ph-no"></small></div>
  <div class="ph-tools"><button class="ph-help" type="button" aria-label="色の見方"><i>？</i></button></div>
</div>
<div class="ph-chips"><div class="ph-wait"></div></div>
<div class="ph-cardhost"></div>
<div class="ph-drawn">
  <div class="ph-latest"><small>いま出た番号</small><b class="ph-latest-n none">--</b></div>
  <div class="ph-past"><small>これまで <b class="ph-drawn-n">0</b> 個</small><div class="ph-history"></div></div>
</div>
<div class="ph-note"></div>
<div class="ph-result"></div>
<div class="ph-venue">
  <div class="ph-venue-h"><b>会場では</b><span class="ph-count"></span></div>
  <div class="ph-stats">
    <span><small>ビンゴ</small><b data-k="bingo">0</b><small>人</small></span>
    <span><small>リーチ</small><b data-k="reach">0</b><small>人</small></span>
    <span><small>景品の残り</small><b data-k="left">0</b></span>
  </div>
  <div class="ph-news"></div>
</div>
<div class="ph-toast"></div>
<div class="ph-overlay"></div>
`

const HISTORY_MAX = 8 // 「これまで」に並べる番号の数（いま出た番号は別に大きく出す）
const NAMES_MAX = 3 // 会場のようすに並べる名前の数（あとは「ほか N 人」）

// 演出の見方（色 → 自分のカードに何が起きそうか）。参加の画面と、右上の「？」で出す
const GUIDE_HTML = `
<div class="ph-guide">
  <h4>色の見方</h4>
  <p>次の番号が <b>あなたのカード</b>にありそうなほど、青 → 緑 → 赤 → 金に変わります（なかった、もあります）。</p>
  <ol class="tier-guide">${tierGuide(MY_TIER_WORD, TIER_QUIET)}</ol>
  <p>色は <b>あなただけ</b>のもの。となりの人とは違います。虹が出たら、ビンゴ確定！</p>
</div>`

// 本番（サーバーにつないだ本物のスマホ）用の指定。何も渡さなければ、いままでのデモ
export interface PhoneOptions {
  // 枠とにせもののステータスバーを出さない・音は自分のスマホから全部鳴らす・参加はもう済んでいる（最初の画面は「はじめる」）・
  // つなぎ直したら snapshot.live からいまの状態に戻る
  live?: boolean
}

// 本番のスマホの音の切りかえ（右上のボタン）。最初は音なし: 会場では大画面から鳴るので、1,000 台が一斉に鳴るとうるさい。
// 会場の外から参加する人は大画面の音が聞こえないので、自分で入れられるようにする。選んだものはスマホに残す
const SOUND_KEY = 'bingoo:sound'
const SPEAKER = (on: boolean) =>
  `<svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true"><path d="M4 9h4l5-4v14l-5-4H4z" fill="currentColor"/>${
    on
      ? '<path d="M16 8.5a5 5 0 0 1 0 7M18.5 6a8.5 8.5 0 0 1 0 12" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"/>'
      : '<path d="M16.5 9.5l5 5M21.5 9.5l-5 5" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"/>'
  }</svg>`

function loadSound(): boolean {
  try {
    return localStorage.getItem(SOUND_KEY) === '1'
  } catch {
    return false
  }
}

function saveSound(on: boolean): void {
  try {
    localStorage.setItem(SOUND_KEY, on ? '1' : '0')
  } catch {
    // 残せなくても、この画面の間は効く
  }
}

// 本番で、受付中に「はじめる」を押した人に出しておく知らせ（ゲームが動き出したら消す）
const WAIT_NOTE = '始まるまで、このまま待っていてね'
// ゲームが終わったときの知らせ（終わったあとにつないだ人にも出す）
const END_NOTE = 'ビンゴ大会は終わりました。おつかれさまでした'

// 開けた番号が自分のカードにとって何だったか（手元で計算する）
interface Judge {
  outcome: AoriOutcome
  cell: number // カードのマス（なければ -1）
  reachBefore: number
  reachAfter: number
  justWon: boolean
}

export class PhoneView {
  private readonly root: HTMLDivElement
  private readonly card: CardView
  private readonly spin: HandSpin
  private cells: number[] = []
  private mask = FREE_MASK
  private won = false
  private joined = false
  private rank = 0 // ビンゴした順番（同じ番号でそろった人は同じ順番）
  private ties = 0 // 自分と同じ番号でそろった人数（自分を含む）
  private name = 'あなた'
  private cardNo = 0
  private history: number[] = []
  private generation = 0
  private drawNo = 0 // いまの抽選
  private readonly live: boolean
  private begun = false // 本番: 「はじめる」を押した（つなぎ直しで、参加の画面をもう一度出さない）
  private soundOn = false // 本番: 自分のスマホから音を出す
  private waitNote = false // 本番: 「始まるまで…」の知らせを出している
  private venueDraw = 0 // 会場のようすに出した、いちばん新しい抽選（古い抽選の結果で上書きしない）

  constructor(
    host: HTMLElement,
    hub: LocalHub,
    private readonly clock: Clock,
    private readonly send: (cmd: PhoneCommand) => void,
    opts: PhoneOptions = {},
  ) {
    this.live = opts.live ?? false
    // 画面の中身がちょうど 390×844 になるように、枠は外側の要素で描く（本番は枠なしで、画面いっぱいに合わせる）
    const frame = h('div', this.live ? 'phone-frame live' : 'phone-frame')
    this.root = h('div', this.live ? 'phone live' : 'phone', PHONE_HTML)
    frame.append(this.root)
    host.append(frame)
    if (this.live) fit(frame, 390, 844)
    else fit(frame, 410, 864)
    this.card = new CardView(this.$('.ph-cardhost'), { speed: clock.speed })
    // デモでは大画面と同じ PC から鳴るので、手元の演出は自分だけの音にする（本番のスマホは 'all'）
    this.spin = new HandSpin(this.root, { speed: clock.speed, sound: this.live ? 'all' : 'personal' })
    this.$('.ph-help').addEventListener('click', () => this.showGuide())
    if (this.live) this.setupSound()
    hub.subscribe((m) => this.on(m))
  }

  // 本番: 音の切りかえのボタン。ブラウザは、画面に触れたあとでないと音を出させないので、
  // 音ありを選んでいる人は、最初に触れたときに音の仕組みを起こす（読み込み直したあとも、どこかに触れれば鳴る）
  private setupSound(): void {
    const btn = h('button', 'ph-sound')
    btn.type = 'button'
    this.$('.ph-help').before(btn)
    btn.addEventListener('click', () => this.setSound(!this.soundOn))
    document.addEventListener('pointerdown', () => this.soundOn && engine.unlock(), { capture: true })
    this.setSound(loadSound(), false)
  }

  private setSound(on: boolean, tap = true): void {
    this.soundOn = on
    engine.enabled = on
    if (on) engine.unlock()
    if (tap) {
      saveSound(on)
      if (on) sfx.uiTap() // 入れたら、すぐ小さく鳴らして、聞こえるか分かるようにする
    }
    const btn = this.$<HTMLButtonElement>('.ph-sound')
    btn.innerHTML = `${SPEAKER(on)}<span>${on ? '音あり' : '音なし'}</span>`
    btn.classList.toggle('on', on)
    btn.setAttribute('aria-pressed', String(on))
    btn.setAttribute('aria-label', on ? '音を消す' : '音を出す')
  }

  private $<T extends HTMLElement = HTMLElement>(selector: string): T {
    return q<T>(this.root, selector)
  }

  private get speed(): number {
    return this.clock.speed
  }

  private on(m: Msg): void {
    if (this.waitNote && m.type === 'drawScheduled') {
      this.waitNote = false
      this.setNote('')
    }
    switch (m.type) {
      case 'snapshot':
        return this.onSnapshot(m)
      case 'joined':
        this.setCount(m.count)
        return
      case 'finalBall':
        // 大画面の「この 1 球で景品がなくなる」と同時に（結果ではなく、これから起きることなので、先に出してよい）
        this.setNews(`<b>この 1 球で景品がなくなる！</b><span>景品の残り ${fmt(m.prizesLeft)}</span>`)
        return
      case 'idle':
        this.setTotals(m.totals)
        return
      case 'drawScheduled':
        if (!this.joined) this.join() // 受付を締め切ったら自動で参加する
        this.syncSpeed()
        return this.onScheduled(m)
      case 'numberRevealed':
        void this.onRevealed(m)
        return
      case 'bulkDrawn':
        this.onBulk(m.numbers)
        this.setTotals(m.totals)
        return
      case 'gameOver':
        // 節目の知らせは、見逃しても分かるように画面に残す（数字と、最後にビンゴした人は、会場のようすの欄に出たまま）
        this.setTotals(m.totals)
        this.setNote(END_NOTE)
        return
      default:
        return
    }
  }

  private syncSpeed(): void {
    this.card.setSpeed(this.speed)
    this.spin.setSpeed(this.speed)
  }

  // ---- 参加とカード ---------------------------------------------------------

  private onSnapshot(m: MsgOf<'snapshot'>): void {
    this.generation++
    this.spin.cancel()
    this.drawNo = 0
    this.name = m.me.name
    this.cardNo = m.me.cardNo
    this.cells = deriveCard(m.seed, m.me.cardNo)
    this.mask = FREE_MASK
    this.won = false
    this.rank = 0
    this.ties = 0
    this.history = []
    this.joined = false
    this.waitNote = false
    this.setNote('')
    this.venueDraw = 0
    // 本番では、つないだ時点の状態（live）が付いてくる。デモでは付かない
    const live = this.live ? m.live : undefined
    this.$('.ph-name').textContent = this.name
    this.$('.ph-no').textContent = `No.${cardNoText(this.cardNo)}`
    this.setLatest(null)
    // 会場のようす: つないだ時点の数字（本番のつなぎ直しでも、分かる範囲で出す）
    this.setTotals(m.totals)
    if (live) this.setCount(live.count)
    this.setNews('')
    this.syncSpeed()
    this.card.setCells(this.cells)
    if (live) this.restore(m.drawn, live)
    this.renderCard()
    this.renderHistory()
    this.setResult()
    if (live && live.phase !== 'reception') {
      // もう始まっている: 参加の画面は出さずに、いまのカードを見せる
      this.joined = true
      this.closeOverlay()
      return
    }
    if (this.live && this.begun) {
      // 受付中のつなぎ直し・主催のやり直し: 「はじめる」は押してあるので、新しいカードを配るだけ
      this.closeOverlay()
      this.join()
      this.setWaitNote()
      return
    }
    this.overlay(`
      <div class="ph-join">
        <div class="ph-logo">BINGOO</div>
        <p>ビンゴ大会へようこそ！</p>
        <button class="ph-join-btn">${this.live ? 'はじめる' : '参加する'}</button>
        ${
          this.live
            ? this.soundOn
              ? ''
              : `<button class="ph-join-sound">${SPEAKER(true)}音ありで はじめる</button>
        <small>会場の外から参加するなら、音ありがおすすめ。あとで右上のボタンでも切りかえられます</small>`
            : `<small>このデモでは、あなた以外の ${fmt(m.size - 1)} 人はコンピューターです</small>`
        }
        ${GUIDE_HTML}
      </div>`)
    const start = () => {
      if (this.joined) return // 閉じたあとの画面に残ったボタンが押されても、何もしない
      this.join()
      if (!this.live) return
      this.begun = true
      this.setWaitNote()
    }
    q(this.root, '.ph-join-btn').addEventListener('click', start)
    this.root.querySelector('.ph-join-sound')?.addEventListener('click', () => {
      this.setSound(true)
      start()
    })
  }

  private setWaitNote(): void {
    this.waitNote = true
    this.setNote(WAIT_NOTE)
  }

  // 本番: つないだ（つなぎ直した）時点の自分の状態を、そのまま写す。進行中だった演出は追いかけない（次のメッセージから普通に動く）
  private restore(drawn: number[], s: LiveState): void {
    this.mask = s.mask | FREE_MASK
    this.rank = s.rank
    this.ties = s.ties
    this.won = s.rank > 0 || lineState(this.mask).bingo > 0
    this.history = [...drawn]
    if (drawn.length) this.setLatest(drawn[drawn.length - 1])
    // 終わったあとにつないだ人にも、終わったことが分かるようにする
    if (s.phase === 'done') this.setNote(END_NOTE)
  }

  // 演出の見方は、参加したあとも右上の「？」から見返せる
  private showGuide(): void {
    if (!this.joined || this.$('.ph-overlay').classList.contains('on')) return
    this.overlay(`
      <div class="ph-join">
        ${GUIDE_HTML}
        <button class="ph-join-btn ph-close">閉じる</button>
      </div>`)
    q(this.root, '.ph-close').addEventListener('click', () => this.closeOverlay())
  }

  // 見逃すと困る知らせ（始まるまで待つ・終わった）は、トーストではなく画面に残す
  private setNote(text: string): void {
    const el = this.$('.ph-note')
    el.textContent = text
    el.classList.toggle('on', text !== '')
    this.fitBottom()
  }

  // 知らせとビンゴの結果が両方出ていて、下が足りないとき（ゲームの終わりごろ）は、出た番号の欄を詰める（styles.css の .phone.tight）。
  // 出来事も出ていれば、会場の数字の行を省く（tight-news）。古い iPhone（iOS 15.3 まで）は :has() が効かないので、クラスで切りかえる
  private fitBottom(): void {
    const on = (s: string) => this.$(s).classList.contains('on')
    const tight = on('.ph-note') && on('.ph-result')
    this.root.classList.toggle('tight', tight)
    this.root.classList.toggle('tight-news', tight && on('.ph-news'))
  }

  // ビンゴしたら、順番とカードの No. を出したままにする（景品は会場で渡すので、そのときにこの画面を見せてもらう）。
  // まだなら隠す
  private setResult(): void {
    const el = this.$('.ph-result')
    const on = this.won && this.rank > 0
    el.classList.toggle('on', on)
    el.innerHTML = on
      ? `<b>ビンゴ！ 第 ${fmt(this.rank)} 位${this.ties >= 2 ? `<small>（同時に ${fmt(this.ties)} 人）</small>` : ''}</b>` +
        `<small>景品は会場で渡します。この画面を見せてください</small><span>カード No. ${cardNoText(this.cardNo)}</span>`
      : ''
    this.fitBottom()
  }

  private join(): void {
    if (this.joined) return
    this.joined = true
    // 本番では、名前を入れたときにもう参加している（1 万台がいっせいに送らないように、ここでは送らない）
    if (!this.live) this.send({ type: 'join' })
    this.closeOverlay()
    void this.card.deal()
  }

  private renderCard(): void {
    this.card.setMarks(this.mask, {
      waiting: this.won ? [] : waitingCells(this.mask),
      line: bingoCells(this.mask),
    })
    this.renderChip()
  }

  // カードの上の帯: リーチの「あと〇〇」、上がったら順位
  private renderChip(): void {
    const el = this.$('.ph-wait')
    const lines = lineState(this.mask).reach
    // 「あと」のあとの番号は、番号の玉を並べる（ほかの所と同じ見せ方）
    const rest = (nums: number[]) => `<span class="ph-rest"><small>あと</small>${nums.map((n) => numHtml(n)).join('')}</span>`
    if (this.won) {
      el.className = 'ph-wait done'
      el.innerHTML = `<b>ビンゴ！</b>${this.rank ? `<span>第 ${this.rank} 位</span>` : ''}`
    } else if (lines) {
      el.className = 'ph-wait on'
      const kind = lines >= 3 ? 'トリプルリーチ' : lines === 2 ? 'ダブルリーチ' : 'リーチ'
      el.innerHTML = `<b>${kind}</b>${rest(waitingCells(this.mask).map((c) => this.cells[c]))}`
    } else {
      el.className = 'ph-wait'
      el.textContent = ''
    }
  }

  private waitingLabels(): string[] {
    return waitingCells(this.mask).map((c) => labelOf(this.cells[c]))
  }

  // これまでに出た番号（いま出た番号は除いて、新しい順）。自分のカードにあった番号は、スタンプと同じ桃色の地にする
  private renderHistory(): void {
    this.$('.ph-drawn-n').textContent = String(this.history.length)
    this.$('.ph-history').innerHTML = this.history
      .slice(-HISTORY_MAX - 1, -1)
      .reverse()
      .map((n) => `<span class="${this.cells.includes(n) ? 'mine' : ''}">${numHtml(n)}</span>`)
      .join('')
  }

  // いま出た番号（null で「--」。none のクラスで控えめにする。古い iPhone では :has() が効かないので、クラスで分ける）
  private setLatest(n: number | null): void {
    const el = this.$('.ph-latest-n')
    el.innerHTML = n === null ? '--' : numHtml(n)
    el.classList.toggle('none', n === null)
  }

  // ---- 抽選（自分の段階で溜め、番号は大画面と同時に出る） ----------------------

  private onScheduled(m: MsgOf<'drawScheduled'>): void {
    const drawn = new Set(this.history)
    this.drawNo = m.drawNo
    this.spin.start({
      tier: m.personal.tier,
      waiting: m.personal.waiting,
      pool: Array.from({ length: 75 }, (_, i) => i + 1).filter((n) => !drawn.has(n)),
      beats: m.personal.beats,
      revealAt: m.revealAt,
      venueBeats: m.beats, // 番号が見える瞬間を、大画面の抽選機に合わせる
      venueVariant: m.style,
    })
  }

  // 大画面の公開と同時に手元でも番号に着地させ、自分のカードに押す
  private async onRevealed(m: MsgOf<'numberRevealed'>): Promise<void> {
    if (m.drawNo !== this.drawNo) {
      // 本番で、抽選の途中からつないだ: 回す演出は見ていないので、番号だけをカードに押す（押しそこねると、カードがずれたままになる）
      if (this.live) this.catchUp(m)
      return
    }
    const gen = this.generation
    let told = false
    // 会場の結果は、自分の結果（着地 → 当たり・はずれ → スタンプ・リーチ）のあとに出す。途中で抜けても、同じゲームなら必ず出す
    const venue = () => {
      if (told || gen !== this.generation) return
      told = true
      this.drawVenue(m)
    }
    try {
      const j = this.judge(m.n)
      if (j.justWon) this.setRank(m)
      // いま出た番号と、これまでの番号は、手元の演出の下に先に出しておく（演出が引っ込むと見える）
      this.setLatest(m.n)
      replay(this.$('.ph-latest'), 'pop')
      this.history.push(m.n)
      this.renderHistory()
      await this.spin.reveal(m.n)
      if (gen !== this.generation) return
      await this.spin.resolve({ outcome: j.outcome, label: m.label })
      if (gen !== this.generation) return
      await this.applyNumber(j)
      venue()
      if (gen !== this.generation || !j.justWon) return
      await playBingo(this.root, { rank: this.rank, speed: this.speed })
      // 当たりの演出が終わったら、ビンゴの結果を出したままにする
      if (gen === this.generation) this.setResult()
    } finally {
      venue()
    }
  }

  // ビンゴした順番と、同じ番号でそろった人数（自分を含む）
  private setRank(m: MsgOf<'numberRevealed'>): void {
    this.rank = m.rank
    this.ties = m.newBingo
  }

  // 会場のようすに、この番号の結果を出す（大画面の結果の欄と同じ言葉）。古い抽選の結果で、新しい結果を上書きしない
  private drawVenue(m: MsgOf<'numberRevealed'>): void {
    if (m.drawNo < this.venueDraw) return
    this.venueDraw = m.drawNo
    this.setTotals(m.totals)
    const body =
      m.newBingo > 0
        ? `<b>ビンゴ ${fmt(m.newBingo)} 人！</b>${this.namesHtml(m.names, m.newBingo)}`
        : m.newReach > 0
          ? `<b>リーチ +${fmt(m.newReach)} 人</b>`
          : '<span>ビンゴなし</span>'
    this.setNews(`${numHtml(m.n)}${body}`, m.newBingo > 0)
  }

  private catchUp(m: MsgOf<'numberRevealed'>): void {
    if (this.history.includes(m.n)) return
    const j = this.judge(m.n)
    this.setLatest(m.n)
    this.drawVenue(m)
    this.history.push(m.n)
    if (j.cell >= 0) {
      this.mask |= 1 << j.cell
      if (j.justWon) {
        this.won = true
        this.setRank(m)
      }
    }
    this.renderCard()
    this.renderHistory()
    if (j.justWon) this.setResult()
  }

  private judge(n: number): Judge {
    const before = lineState(this.mask)
    const cell = this.won ? -1 : this.cells.indexOf(n)
    const after = cell >= 0 ? lineState(this.mask | (1 << cell)) : before
    const justWon = cell >= 0 && after.bingo > 0
    let outcome: AoriOutcome = 'none'
    if (justWon) outcome = 'bingo'
    else if (cell >= 0 && after.reach > before.reach) outcome = after.reach >= 2 ? 'double' : 'reach'
    else if (cell >= 0) outcome = 'hit'
    return { outcome, cell, reachBefore: before.reach, reachAfter: after.reach, justWon }
  }

  // 開けた番号を、自分のカードに押す
  private async applyNumber(j: Judge): Promise<void> {
    if (j.cell < 0) return
    const gen = this.generation
    this.mask |= 1 << j.cell
    if (j.justWon) this.won = true
    await this.card.stamp(j.cell)
    if (gen !== this.generation) return
    this.renderCard()
    if (j.justWon) {
      await this.card.celebrateLine(bingoCells(this.mask))
    } else if (j.reachAfter > j.reachBefore) {
      await playReach(this.root, { lines: j.reachAfter, waiting: this.waitingLabels(), speed: this.speed })
    }
  }

  private onBulk(numbers: number[]): void {
    let mine = 0
    for (const n of numbers) {
      this.history.push(n)
      const cell = this.cells.indexOf(n)
      if (cell >= 0 && !this.won) {
        this.mask |= 1 << cell
        mine++
      }
    }
    this.renderCard()
    this.renderHistory()
    this.setLatest(numbers[numbers.length - 1])
    this.toast(`早送り: ${numbers.length} 個出ました（カードにあったのは ${mine} 個）`)
  }

  // ---- 会場のようす（大画面に出ていることを、いちばん下に控えめに） --------------
  // 色は中立（期待度の色は、自分のカードの話だけに使う）

  private setTotals(t: Totals): void {
    const set = (k: string, v: number) => {
      this.$(`.ph-stats [data-k="${k}"]`).textContent = fmt(v)
    }
    set('bingo', t.winners)
    set('reach', t.reachHolders)
    set('left', t.prizesLeft)
    if (t.size > 0) this.setCount(t.size)
  }

  // 参加している人数（本番は、始まったあとにも人が入ってくる）
  private setCount(n: number): void {
    this.$('.ph-count').textContent = n > 0 ? `参加 ${fmt(n)} 人` : ''
  }

  // いちばん新しい出来事（1〜2 行）。big は、ビンゴが出たときなど、少しだけ目立たせる
  private setNews(html: string, big = false): void {
    const el = this.$('.ph-news')
    el.innerHTML = html
    el.classList.toggle('on', html !== '')
    el.classList.toggle('big', big)
    if (html) replay(el, 'pop')
    this.fitBottom()
  }

  // 名前の並び（NAMES_MAX 人まで。あとは「ほか N 人」）。自分は「あなた」の札
  private namesHtml(list: readonly Pick<Who, 'name' | 'isMe'>[], total = list.length): string {
    // 自分がいれば、いちばん前に出す（見落とさないように）
    const sorted = [...list].sort((a, b) => Number(b.isMe) - Number(a.isMe))
    const shown = sorted.slice(0, NAMES_MAX)
    const rest = Math.max(0, total - shown.length)
    const names = shown.map((x) => whoHtml(x)).join(SEP)
    return `<span class="ph-names">${names}${rest ? `<small>ほか ${fmt(rest)} 人</small>` : ''}</span>`
  }

  // ---- 共通 -----------------------------------------------------------------

  private overlay(html: string): void {
    const ov = this.$('.ph-overlay')
    ov.innerHTML = html
    ov.classList.add('on')
  }

  private closeOverlay(): void {
    this.$('.ph-overlay').classList.remove('on')
  }

  private toast(text: string): void {
    const el = this.$('.ph-toast')
    el.textContent = text
    replay(el, 'on')
  }
}

// 会場のようすの名前 1 人分（自分は「あなた」の札）と、名前の区切り
function whoHtml(x: { name: string; isMe: boolean }): string {
  return x.isMe ? '<em class="ph-me">あなた</em>' : `<span class="ph-who-n">${esc(x.name)}</span>`
}
const SEP = '<i class="ph-sep">・</i>'

// カードの No.（5 桁にそろえる）。名前の横と、ビンゴの結果に出す（景品を渡すときに、主催の一覧と見比べる）
function cardNoText(n: number): string {
  return String(n).padStart(5, '0')
}
