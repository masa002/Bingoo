import { describe, expect, it } from 'vitest'
import { labelOf } from '../core/card'
import type { Msg, MsgOf } from '../net/protocol'
import { inflate, type Frame } from '../net/wire'
import { Engine, type EngineDump, type EngineHost, type Outbound } from './engine'

// 偽の時計と偽の参加者で、1 ゲームを最後まで回す

class FakeHost implements EngineHost {
  t = 1_000_000
  alarm: number | null = null
  out: Outbound[] = []
  private n = 0
  constructor(private readonly seed: string) {}
  now(): number {
    return this.t
  }
  setAlarm(at: number | null): void {
    this.alarm = at
  }
  emit(out: Outbound): void {
    this.out.push(out)
  }
  secret(): string {
    return `${this.seed}-${this.n++}-0123456789abcdef`
  }
}

interface Run {
  engine: Engine
  host: FakeHost
  log: string[] // 配ったメッセージ（JSON）
  hostMsgs: MsgOf<'host'>[]
}

interface Opts {
  seed: string
  humans: number
  bots: number
  prizes: number
  restoreEvery?: number // この回数の出来事ごとに、保存 → 復元をはさむ
  lateJoin?: boolean
}

async function play(o: Opts): Promise<Run> {
  const host = new FakeHost(o.seed)
  let engine = await Engine.create(host, 700, { prizes: o.prizes })
  const log: string[] = []
  const hostMsgs: MsgOf<'host'>[] = []
  const humans: number[] = []
  let events = 0
  let seq = 0

  const flush = (): void => {
    for (const out of host.out.splice(0)) {
      const text = JSON.stringify({ at: out.at, to: out.to, msg: out.msg, personal: out.personal ? [...out.personal] : null })
      log.push(text)
      if (out.msg?.type === 'host') hostMsgs.push(out.msg)
      if (out.to === 'host' || out.to === 'crew') continue
      for (const p of out.personal?.keys() ?? []) expect(engine.isBot(p), 'no personal part for bots').toBe(false)
      // 本物の参加者の端末と同じく、JSON で届いたフレームを画面のメッセージに戻せる
      for (const idx of humans) {
        const p = out.personal?.get(idx)
        if (!p) continue
        const msg = inflate(JSON.parse(JSON.stringify({ s: ++seq, at: out.at, b: out.msg ?? undefined, p })) as Frame, idx)
        if (msg.type === 'drawScheduled') expect(msg.personal.beats.length).toBeGreaterThan(0)
      }
    }
  }

  const maybeRestore = (): void => {
    if (!o.restoreEvery || ++events % o.restoreEvery) return
    const dump = JSON.parse(JSON.stringify(engine.dump()))
    const seats = JSON.parse(JSON.stringify(engine.seats()))
    engine = Engine.restore(host, 700, dump, seats)!
  }

  for (let i = 0; i < o.humans; i++) {
    const r = engine.join(`人${i}`)
    if ('error' in r) throw new Error(r.error)
    humans.push(r.idx)
    expect(engine.snapshot(r.idx).me.cardNo).toBe(r.cardNo)
  }
  await engine.command({ type: 'bots', count: o.bots })
  await engine.command({ type: 'next' })
  await engine.command({ type: 'auto', on: true })
  flush()

  for (let guard = 0; guard < 200000 && engine.phase !== 'done'; guard++) {
    if (host.alarm === null) throw new Error(`stuck at ${JSON.stringify(hostMsgs[hostMsgs.length - 1])}`)
    host.t = Math.max(host.t, host.alarm + (guard % 7) * 9) // 起こされるのが少し遅れる
    engine.onAlarm()
    flush()
    if (o.lateJoin && engine.game.drawCount === 6 && humans.length === o.humans) {
      const r = engine.join('おくれた人')
      if ('error' in r) throw new Error(r.error)
      humans.push(r.idx)
      expect(engine.snapshot(r.idx).live!.mask).not.toBe(1 << 12) // もう出た番号は開いている
    }
    maybeRestore()
  }
  return { engine, host, log, hostMsgs }
}

// 参加者と大画面に配ったメッセージ（主催宛ては除く）
function shared(run: Run): Msg[] {
  return run.log.map((x) => JSON.parse(x) as { to: string; msg: Msg | null }).flatMap((x) => (x.msg && x.to !== 'host' ? [x.msg] : []))
}

function revealed(run: Run): MsgOf<'numberRevealed'>[] {
  return shared(run).filter((m): m is MsgOf<'numberRevealed'> => m.type === 'numberRevealed')
}

describe('Engine', () => {
  it('1 ゲームを最後まで進める（本物 40 人 + 仮想 260 人）。ビンゴした人が景品の数に届いた回で終わる', async () => {
    const run = await play({ seed: 'a', humans: 40, bots: 260, prizes: 10 })
    const e = run.engine
    expect(e.phase).toBe('done')
    const msgs = shared(run)
    const seen = new Set(msgs.map((m) => m.type))
    for (const t of ['joined', 'drawScheduled', 'numberRevealed', 'idle', 'gameOver']) expect(seen, t).toContain(t)
    // 終わったのは、ビンゴした人が 10 人に届いた回。その前の回までは届いていない
    const rs = revealed(run)
    expect(rs[rs.length - 1].totals.winners).toBeGreaterThanOrEqual(10)
    for (const r of rs.slice(0, -1)) expect(r.totals.winners).toBeLessThan(10)
    expect(msgs.filter((m) => m.type === 'gameOver')).toHaveLength(1)
    expect(e.totals()).toMatchObject({ prizes: 10, prizesLeft: 0, phase: 'done' })
    // 番号の順番（rank）は、この回より前にビンゴした人数 + 1。だれもそろわなければ 0
    for (const r of rs) expect(r.rank).toBe(r.newBingo ? r.totals.winners - r.newBingo + 1 : 0)
  })

  it('「この 1 球で終わり」は、ビンゴした人が景品の数に届く回の前に 1 回だけ知らせる', async () => {
    const run = await play({ seed: 'final', humans: 12, bots: 188, prizes: 6 })
    const types = shared(run).map((m) => m.type)
    expect(types.filter((t) => t === 'finalBall')).toHaveLength(1)
    expect(types.slice(-4)).toEqual(['finalBall', 'drawScheduled', 'numberRevealed', 'gameOver'])
    const final = shared(run).find((m): m is MsgOf<'finalBall'> => m.type === 'finalBall')!
    const rs = revealed(run)
    const before = rs[rs.length - 2].totals
    expect(final.prizesLeft).toBe(before.prizesLeft)
    expect(rs[rs.length - 1].newBingo).toBeGreaterThanOrEqual(final.prizesLeft)
  })

  it('同じ番号でそろった人は同じ順番。景品の数を超えても、全員を記録する', async () => {
    const run = await play({ seed: 'tie', humans: 5, bots: 800, prizes: 1 })
    const e = run.engine
    expect(e.phase).toBe('done')
    const rows = e.results()
    // 景品は 1 つでも、最初の回にそろった全員が 1 番
    expect(rows.length).toBeGreaterThan(1)
    expect(rows.every((r) => r.rank === 1 && r.drawNo === rows[0].drawNo)).toBe(true)
    const last = revealed(run).pop()!
    expect(last).toMatchObject({ newBingo: rows.length, rank: 1 })
    expect(last.totals).toMatchObject({ winners: rows.length, prizes: 1, prizesLeft: 0 })
    for (const idx of e.game.winners) expect(e.snapshot(idx).live).toMatchObject({ rank: 1, ties: rows.length, phase: 'done' })
  })

  it('ビンゴした人の一覧は、ビンゴした順。順番・何回目・そろった番号が付く', async () => {
    const run = await play({ seed: 'rows', humans: 30, bots: 370, prizes: 25 })
    const e = run.engine
    const rows = e.results()
    expect(rows.length).toBe(e.game.winners.length)
    expect(rows.length).toBeGreaterThanOrEqual(25)
    rows.forEach((r, i) => {
      const idx = e.game.winners[i]
      const p = e.game.players[idx]
      const first = rows.findIndex((x) => x.drawNo === r.drawNo)
      const ties = rows.filter((x) => x.drawNo === r.drawNo).length
      if (i > 0) expect(r.drawNo).toBeGreaterThanOrEqual(rows[i - 1].drawNo)
      expect(r).toEqual({ rank: first + 1, name: p.name, cardNo: p.cardNo, drawNo: p.bingoDraw, label: labelOf(e.game.drawn[r.drawNo - 1]), bot: e.isBot(idx) })
      // スマホのいまの状態（snapshot）にも、同じ順番が出る
      expect(e.snapshot(idx).live).toMatchObject({ rank: first + 1, ties })
    })
    // 同じ回に何人もそろった場面と、本物の参加者・仮想の参加者の両方が入っている
    expect(new Set(rows.map((r) => r.rank)).size).toBeLessThan(rows.length)
    expect(rows.some((r) => r.bot) && rows.some((r) => !r.bot)).toBe(true)
    // まだビンゴしていない人は 0
    const rest = e.game.players.find((p) => p.bingoDraw === null)!
    expect(e.snapshot(rest.idx).live).toMatchObject({ rank: 0, ties: 0 })
  })

  it('番号が尽きたら、ビンゴした人が景品の数に届かなくても終わる', async () => {
    const run = await play({ seed: 'empty', humans: 3, bots: 0, prizes: 1000 })
    const e = run.engine
    expect(e.phase).toBe('done')
    expect(e.game.drawCount).toBe(75)
    expect(shared(run).filter((m) => m.type === 'finalBall')).toHaveLength(0)
    expect(shared(run).pop()).toMatchObject({ type: 'gameOver', totals: { remaining: 0, prizes: 1000 } })
  })

  it('メッセージの時刻は、後戻りしない', async () => {
    const run = await play({ seed: 'b', humans: 12, bots: 88, prizes: 5 })
    let last = 0
    for (const x of run.log) {
      const o = JSON.parse(x) as { at: number; to: string }
      if (o.to === 'host') continue
      expect(o.at).toBeGreaterThanOrEqual(last)
      last = o.at
    }
  })

  it('途中で何度止まっても、保存した状態から同じ結果になる', async () => {
    const base = { seed: 'c', humans: 25, bots: 175, prizes: 8 }
    const a = await play(base)
    const b = await play({ ...base, restoreEvery: 3 })
    expect(b.engine.phase).toBe('done')
    // 主催の画面への知らせは、復元のたびに送り直すので比べない
    const all = (run: Run): string[] => run.log.filter((x) => (JSON.parse(x) as { to: string }).to !== 'host')
    expect(all(b)).toEqual(all(a))
    expect(b.engine.results()).toEqual(a.engine.results())
  })

  it('抽選の途中（番号が出る前）で止まっても、同じ番号が同じ時刻に出る', async () => {
    const start = async () => {
      const host = new FakeHost('spin')
      const engine = await Engine.create(host, 700, { prizes: 3 })
      for (let i = 0; i < 30; i++) engine.join(`人${i}`)
      await engine.command({ type: 'next' })
      host.out = []
      return { host, engine }
    }
    const a = await start()
    const b = await start()
    const dump = JSON.parse(JSON.stringify(b.engine.dump())) as EngineDump
    expect(dump.step.k).toBe('spin')
    const back = Engine.restore(b.host, 700, dump, JSON.parse(JSON.stringify(b.engine.seats())))!
    expect(driver(back, b.host).until('numberRevealed')).toEqual(driver(a.engine, a.host).until('numberRevealed'))
  })

  it('参加だけして止まっても、参加者の表から戻せる', async () => {
    const host = new FakeHost('f')
    const engine = await Engine.create(host, 700, { prizes: 5 })
    engine.join('はな')
    await engine.command({ type: 'bots', count: 30 })
    await engine.command({ type: 'next' })
    for (let i = 0; i < 12 && engine.game.drawCount < 2; i++) {
      host.t = host.alarm!
      engine.onAlarm()
    }
    // 状態を保存したあとに、途中から 1 人参加した（保存されるのは、参加者の表だけ）
    const dump = JSON.parse(JSON.stringify(engine.dump()))
    const late = engine.join('おくれた人')
    if ('error' in late) throw new Error(late.error)
    const seats = JSON.parse(JSON.stringify(engine.seats()))
    const back = Engine.restore(host, 700, dump, seats)!
    expect(back.game.size).toBe(32)
    expect(back.snapshot(late.idx)).toEqual(engine.snapshot(late.idx))
    expect(back.snapshot(0)).toEqual(engine.snapshot(0))
  })

  it('前の版で保存した状態（v: 1）は戻さずに null を返す（落ちない）', async () => {
    const host = new FakeHost('old')
    const engine = await Engine.create(host, 700, { prizes: 5 })
    engine.join('はな')
    const now = engine.dump()
    // 前の版の形: 景品の設定や在庫、イベントの記録が入っていた
    const old = {
      ...now,
      v: 1,
      settings: { lower: 5, upper: 2, dc: 3 },
      stock: { lower: [], upper: [] },
      pace: now.rng,
      target: 0,
      dcPool: [],
      prizeOf: [],
      pending: [],
      balls: [],
      entrants: [],
      lastEventAt: -10,
      moles: 0,
      wilds: 0,
      rev: 1,
      pendingEvent: null,
    }
    host.alarm = null
    expect(Engine.restore(host, 700, old as unknown as EngineDump, engine.seats())).toBeNull()
    expect(Engine.restore(host, 700, {} as EngineDump, [])).toBeNull()
    expect(host.alarm).toBeNull() // 何も始めていない
  })

  it('ゲーム中も途中から参加できる。終わったら参加できない', async () => {
    const run = await play({ seed: 'late', humans: 10, bots: 90, prizes: 5, lateJoin: true })
    const e = run.engine
    expect(e.phase).toBe('done')
    expect(e.game.players.some((p) => p.name === 'おくれた人')).toBe(true)
    expect(e.join('もっとおくれた人')).toEqual({ error: 'このゲームは、もう参加を締め切りました' })
    expect(e.publicState('X').canJoin).toBe(false)
  })

  it('仮想の参加者は受付中だけ足せて、本人宛ての部分は配らない', async () => {
    const host = new FakeHost('bots')
    const engine = await Engine.create(host, 700, { prizes: 5 })
    engine.join('はな')
    await engine.command({ type: 'bots', count: 40 })
    expect(engine.game.size).toBe(41)
    expect(engine.hostState()).toMatchObject({ players: 41, bots: 40 })
    await engine.command({ type: 'next' })
    const draw = host.out.find((o) => o.msg?.type === 'drawScheduled')!
    expect([...draw.personal!.keys()]).toEqual([0])
    host.out = []
    await engine.command({ type: 'bots', count: 10 })
    expect(engine.game.size).toBe(41)
    expect(host.out.map((o) => o.msg)).toContainEqual({ type: 'notice', text: '仮想の参加者を足せるのは、受付中だけです' })
  })

  it('やり直すと、同じ人のまま配り直す', async () => {
    const host = new FakeHost('e')
    const engine = await Engine.create(host, 700, { prizes: 5 })
    const a = engine.join('はな')
    await engine.command({ type: 'bots', count: 20 })
    const before = engine.snapshot(0)
    await engine.command({ type: 'reset', settings: { prizes: 7 } })
    const after = engine.snapshot(0)
    expect('idx' in a && a.idx).toBe(0)
    expect(after.me.name).toBe('はな')
    expect(after.seed).not.toBe(before.seed)
    expect(after.totals).toMatchObject({ prizes: 7, prizesLeft: 7 })
    expect(engine.hostState().settings).toEqual({ prizes: 7 })
    expect(engine.game.size).toBe(21)
    expect(engine.roster).toBe(2)
    // 景品の数がおかしければ、やり直さずに主催へ知らせる
    host.out = []
    await engine.command({ type: 'reset', settings: { prizes: 0 } })
    expect(engine.roster).toBe(2)
    expect(host.out.map((o) => o.msg)).toContainEqual({ type: 'notice', text: '景品の数が正しくありません。やり直していません' })
  })

  it('2 人の主催がほぼ同時に「次へ」を押しても、1 回しか進まない', async () => {
    const host = new FakeHost('twice')
    const engine = await Engine.create(host, 700, { prizes: 5 })
    for (let i = 0; i < 50; i++) engine.join(`人${i}`)
    const t = driver(engine, host)

    // 「ゲームを始める」を 2 人が押した: 1 回目で始まって 1 球目を引く。2 回目は捨てる
    const reception = engine.hostState().step
    await engine.command({ type: 'next', from: reception })
    host.out = []
    await engine.command({ type: 'next', from: reception })
    // 捨てたら、押した画面に、いまの位置を送り直す
    const resent = host.out.filter((o) => o.msg?.type === 'host').map((o) => o.msg as MsgOf<'host'>)
    expect(resent.length).toBe(1)
    expect(resent[0].step).toBe(engine.hostState().step)
    t.untilIdle()
    expect(engine.game.drawCount).toBe(1)

    // 次の番号も、同じ位置から 2 回押して 1 球だけ
    const idle = engine.hostState().step
    await engine.command({ type: 'next', from: idle })
    t.untilIdle()
    await engine.command({ type: 'next', from: idle }) // 前の回の「次へ」が、あとから届いた
    expect(engine.hostState().busy).toBe(false)
    expect(engine.game.drawCount).toBe(2)

    // from のない「次へ」は、今までどおり効く（デモ・試験用）
    await engine.command({ type: 'next' })
    expect(engine.hostState().busy).toBe(true)
  })

  it('参加者の操作は何も変えないので、false を返す（保存する側は書かない）', async () => {
    const host = new FakeHost('changed')
    const engine = await Engine.create(host, 700, { prizes: 5 })
    engine.join('はな')
    await engine.command({ type: 'bots', count: 20 })
    const before = JSON.stringify(engine.dump())
    expect(engine.player(0, { type: 'join' })).toBe(false)
    expect(engine.player(5, { type: 'join' })).toBe(false) // 仮想の参加者
    expect(engine.player(99, { type: 'join' })).toBe(false) // いない人
    expect(JSON.stringify(engine.dump())).toBe(before)
  })
})

// 時刻を、次に起こしてもらう時刻まで進めて起こす
function driver(engine: Engine, host: FakeHost) {
  const step = (): void => {
    host.t = host.alarm!
    engine.onAlarm()
  }
  return {
    step,
    // 主催の「次へ」を待つところまで進める
    untilIdle(): void {
      for (let i = 0; i < 5000 && engine.hostState().busy; i++) step()
    },
    // その型のメッセージが出るまで進める（出たら、それまでの分は捨てる）
    until(type: Msg['type']): Outbound {
      for (let i = 0; i < 20000; i++) {
        const hit = host.out.find((o) => o.msg?.type === type)
        if (hit) {
          host.out = host.out.slice(host.out.indexOf(hit) + 1)
          return hit
        }
        host.out = []
        step()
      }
      throw new Error(`no ${type}`)
    },
  }
}
