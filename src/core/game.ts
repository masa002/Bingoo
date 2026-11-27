import { FREE_MASK, deriveCard, lineState } from './card'
import { Rng, hash128 } from './rng'

export interface Player {
  idx: number
  cardNo: number
  name: string
  isMe: boolean
  cells: number[]
  mask: number
  reach: number // リーチのライン数（上がった人は 0）
  bingoDraw: number | null // 上がった抽選回
}

// ある番号を出したときの影響。公開の前に計算して、演出の段階を決めるのに使う
export interface Impact {
  n: number
  hits: number // その番号を持っている人（上がった人は除く）
  newReach: number // リーチ 0 本 → 1 本以上になる人
  moreReach: number // リーチの本数が増える人（ダブルリーチ等）
  newBingo: number
  bingoIdx: number[]
  me: { hit: boolean; reach: boolean; bingo: boolean }
}

// ある番号が、その人のカードにとって何を意味するか（スマホの期待度を決めるのに使う）
export const OUT = { none: 0, hit: 1, reach: 2, bingo: 3 } as const
// いまのカードで、このあと起こりうること（ビットの和）
export const CAN = { hit: 1, reach: 2, bingo: 4 } as const

// 保存用。カードの中身はシードとカード番号から作り直せるので、変わるものだけを持つ
export interface GameDump {
  seed: string
  deckSeed: string
  players: { name: string; cardNo: number }[]
  mask: number[]
  bingoDraw: (number | null)[]
  drawn: number[]
  winners: number[]
}

// 全員のカードと抽選の列。純粋な計算だけで、通信も描画も知らない
export class Game {
  readonly seed: string
  readonly players: Player[] = []
  readonly deck: number[]
  readonly drawn: number[] = []
  readonly winners: number[] = [] // ビンゴした人（ビンゴした順）
  private readonly drawnSet = new Set<number>()
  // 番号 → (人 × 32 + マス) の列。1 抽選の更新が「その番号を持つ人」だけで済む
  private readonly index: number[][] = Array.from({ length: 76 }, () => [])
  private readonly usedCards = new Set<number>()
  readonly deckSeed: string

  // デモは、最初から size 人（0 番が自分、ほかは仮想の参加者）で作る。
  // 本番は size を 0 にして、参加のたびに addPlayer で足す。seed はカードを作るシードで、端末にも配る。
  // 抽選順のシード（deckSeed）は別にして、サーバーの外に出さない（同じにすると、端末から抽選順が分かってしまう）
  constructor(opts: { seed: string; size: number; deckSeed?: string }, nameOf: (rng: Rng) => string) {
    this.seed = opts.seed
    this.deckSeed = opts.deckSeed ?? opts.seed
    const rng = new Rng(`${opts.seed}/players`)
    for (let i = 0; i < opts.size; i++) {
      let cardNo = 0
      do {
        cardNo = 1 + rng.int(99999)
      } while (this.usedCards.has(cardNo))
      this.seat(cardNo, i === 0 ? 'あなた' : nameOf(rng), i === 0)
    }
    this.deck = new Rng(`${this.deckSeed}/deck`).shuffle(Array.from({ length: 75 }, (_, i) => i + 1))
  }

  get size(): number {
    return this.players.length
  }

  get me(): Player {
    return this.players[0]
  }

  private seat(cardNo: number, name: string, isMe: boolean): Player {
    this.usedCards.add(cardNo)
    const p: Player = {
      idx: this.players.length,
      cardNo,
      name,
      isMe,
      cells: deriveCard(this.seed, cardNo),
      mask: FREE_MASK,
      reach: 0,
      bingoDraw: null,
    }
    this.players.push(p)
    p.cells.forEach((n, cell) => {
      if (n) this.index[n].push(p.idx * 32 + cell)
    })
    return p
  }

  // 参加者を 1 人足す（本番）。途中から入った人のカードは、もう出た番号を開けた状態で始める。
  // 入った時点でビンゴになっているカードは配らない（何度か引き直してもだめなら null。終盤はもう入れない）
  addPlayer(name: string): Player | null {
    const rng = new Rng(`${this.seed}/seat/${this.players.length}`)
    for (let tries = 0; tries < 40; tries++) {
      const cardNo = 1 + rng.int(99999)
      if (this.usedCards.has(cardNo)) continue
      const cells = deriveCard(this.seed, cardNo)
      let mask = FREE_MASK
      cells.forEach((n, cell) => {
        if (n && this.drawnSet.has(n)) mask |= 1 << cell
      })
      const s = lineState(mask)
      if (s.bingo > 0) continue
      const p = this.seat(cardNo, name, false)
      p.mask = mask
      p.reach = s.reach
      return p
    }
    return null
  }

  get drawCount(): number {
    return this.drawn.length
  }

  isDrawn(n: number): boolean {
    return this.drawnSet.has(n)
  }

  remaining(): number[] {
    return this.deck.filter((n) => !this.drawnSet.has(n))
  }

  nextInDeck(): number | undefined {
    return this.deck.find((n) => !this.drawnSet.has(n))
  }

  reachHolders(): number {
    let count = 0
    for (const p of this.players) if (p.bingoDraw === null && p.reach > 0) count++
    return count
  }

  // ビンゴした順番と、同じ番号でそろった人数（自分を含む）。同じ番号でそろった人は同じ順番。まだなら両方 0
  rankOf(idx: number): { rank: number; ties: number } {
    const draw = this.players[idx]?.bingoDraw ?? null
    if (draw === null) return { rank: 0, ties: 0 }
    let rank = 0
    let ties = 0
    this.winners.forEach((w, i) => {
      if (this.players[w].bingoDraw !== draw) return
      if (ties === 0) rank = i + 1
      ties++
    })
    return { rank, ties }
  }

  preview(n: number): Impact {
    let hits = 0
    let newReach = 0
    let moreReach = 0
    const bingoIdx: number[] = []
    const me = { hit: false, reach: false, bingo: false }
    for (const e of this.index[n]) {
      const p = this.players[e >> 5]
      if (p.isMe) me.hit = true
      if (p.bingoDraw !== null) continue
      hits++
      const s = lineState(p.mask | (1 << (e & 31)))
      if (s.bingo > 0) {
        bingoIdx.push(p.idx)
        if (p.isMe) me.bingo = true
      } else if (s.reach > p.reach) {
        if (p.reach === 0) newReach++
        else moreReach++
        if (p.isMe) me.reach = true
      }
    }
    return { n, hits, newReach, moreReach, newBingo: bingoIdx.length, bingoIdx, me }
  }

  previewAll(): Impact[] {
    return this.remaining().map((n) => this.preview(n))
  }

  // 番号 n が、全員それぞれのカードにとって何を意味するか（OUT の値。人の番号で引く）
  outcomes(n: number): Uint8Array {
    const out = new Uint8Array(this.players.length)
    for (const e of this.index[n]) {
      const p = this.players[e >> 5]
      if (p.bingoDraw !== null) continue
      const s = lineState(p.mask | (1 << (e & 31)))
      out[p.idx] = s.bingo > 0 ? OUT.bingo : s.reach > p.reach ? OUT.reach : OUT.hit
    }
    return out
  }

  // 残りの番号のどれかで、全員それぞれに起こりうること（CAN のビットの和。人の番号で引く）
  possible(): Uint8Array {
    const can = new Uint8Array(this.players.length)
    const bit = [0, CAN.hit, CAN.hit | CAN.reach, CAN.hit | CAN.bingo]
    for (const n of this.remaining()) {
      const out = this.outcomes(n)
      for (const e of this.index[n]) can[e >> 5] |= bit[out[e >> 5]]
    }
    return can
  }

  apply(n: number): Impact {
    const impact = this.preview(n)
    this.drawn.push(n)
    this.drawnSet.add(n)
    for (const e of this.index[n]) {
      const p = this.players[e >> 5]
      p.mask |= 1 << (e & 31)
      if (p.bingoDraw !== null) continue
      const s = lineState(p.mask)
      if (s.bingo > 0) {
        p.bingoDraw = this.drawn.length
        p.reach = 0
      } else {
        p.reach = s.reach
      }
    }
    this.winners.push(...impact.bingoIdx)
    return impact
  }

  // 保存した状態から戻す（restoreGame から呼ぶ）。
  // 参加者の表（d.players）のほうが、マスの状態（d.mask など）より長くてもよい: 参加のたびに保存するのは表だけにして、
  // 全員分のマスの状態は、抽選などで変わったときにだけ保存する（1 万人の受付で、1 人ごとに全員分を書かないため）。
  // 足りない人は、そのあと何も起きていないので、「いま参加した」のと同じ形（もう出た番号が開いている）で戻せる
  load(d: GameDump): void {
    for (const n of d.drawn) {
      this.drawn.push(n)
      this.drawnSet.add(n)
    }
    d.players.forEach((x, i) => {
      const p = this.seat(x.cardNo, x.name, false)
      if (i < d.mask.length) {
        p.mask = d.mask[i]
        p.bingoDraw = d.bingoDraw[i]
      } else {
        p.cells.forEach((n, cell) => {
          if (n && this.drawnSet.has(n)) p.mask |= 1 << cell
        })
      }
      p.reach = p.bingoDraw === null ? lineState(p.mask).reach : 0
    })
    this.winners.push(...d.winners)
  }
}

export function dumpGame(g: Game): GameDump {
  return {
    seed: g.seed,
    deckSeed: g.deckSeed,
    players: g.players.map((p) => ({ name: p.name, cardNo: p.cardNo })),
    mask: g.players.map((p) => p.mask),
    bingoDraw: g.players.map((p) => p.bingoDraw),
    drawn: g.drawn,
    winners: g.winners,
  }
}

export function restoreGame(d: GameDump): Game {
  const g = new Game({ seed: d.seed, deckSeed: d.deckSeed, size: 0 }, () => '')
  g.load(d)
  return g
}

// 抽選順の約束（ハッシュ）。ゲームの最初に主催の画面へ出しておき、あとから抽選順を変えていないことを確かめられるようにする
export async function commitHash(deck: readonly number[], salt: string): Promise<string> {
  const text = JSON.stringify({ deck, salt })
  if (typeof crypto !== 'undefined' && crypto.subtle) {
    const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))
    return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('')
  }
  // file:// など暗号 API が無い環境の代わり（デモ用）
  return hash128(text).map((x) => x.toString(16).padStart(8, '0')).join('')
}
