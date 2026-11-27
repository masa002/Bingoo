import type { Tier } from '../fx/theme'
import { engine, type FilterSpec } from './engine'
import type { EventSfx } from './types'

// カード・リーチ・ビンゴと、手元のあおりの効果音。音声ファイルは使わず、すべてその場で合成する。
// 単純な音は engine.tone / noise で鳴らし、鐘・金管・合唱のように
// 包絡やフィルタを細かく動かしたい音は engine.ctx のノードを直接組む（出口は効果音バスと残響）。
// 音量は、重ねたときのピークが 0.5 を超えない程度に抑える。スマホで鳴る音（あおり）は控えめにする。
// index.ts でスプレッドして合成するので、this を使わない関数だけで書く

// ---- 小さな部品 ----

// 鳴らせる状態なら AudioContext を返す（未初期化や、音を切っているときは null で、何もしない）
function audio(): AudioContext | null {
  return engine.ready && engine.enabled ? engine.ctx : null
}

// MIDI の音番号を周波数に（60 = C4、69 = A4 = 440Hz、72 = C5、84 = C6、96 = C7）
const hz = (m: number): number => 440 * Math.pow(2, (m - 69) / 12)
const rnd = (a: number, b: number): number => a + Math.random() * (b - a)
const clamp = (x: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, x))
// ±c セントの範囲で音程をわずかにずらす倍率（同じ音が続いても機械的に聞こえないように）
const cents = (c: number): number => Math.pow(2, rnd(-c, c) / 1200)

// 長調の五音音階。きらめきの駆け上がりに使う（どの音が重なっても濁らない）
const PENTA = [0, 2, 4, 7, 9]
const penta = (root: number, i: number): number => root + 12 * Math.floor(i / 5) + PENTA[((i % 5) + 5) % 5]

// 自前で組んだ音の出口。定位を付けて効果音バスへつなぎ、残響へも送る
function outlet(ctx: AudioContext, pan = 0, reverb = 0): GainNode {
  const input = ctx.createGain()
  let tail: AudioNode = input
  if (pan) {
    const p = ctx.createStereoPanner()
    p.pan.value = clamp(pan, -1, 1)
    tail = input.connect(p)
  }
  tail.connect(engine.bus('sfx'))
  if (reverb > 0) {
    const send = ctx.createGain()
    send.gain.value = reverb
    tail.connect(send).connect(engine.reverb)
  }
  return input
}

// ---- 鐘・ベル ----

// 倍音の組（周波数の比・音量・減衰の長さの比）。高い倍音ほど早く消える
type BellKind = 'glass' | 'tube' | 'hand' | 'church' | 'tray'
type Partials = readonly (readonly [number, number, number])[]
const BELLS: Readonly<Record<BellKind, Partials>> = {
  // グロッケン・オルゴール風（きらきら）
  glass: [
    [1, 1, 1],
    [2.756, 0.3, 0.45],
    [5.404, 0.12, 0.25],
    [8.933, 0.05, 0.14],
  ],
  // チューブラーベル風（穏やかなチャイム）
  tube: [
    [1, 1, 1],
    [2.01, 0.45, 0.7],
    [3.02, 0.3, 0.5],
    [4.17, 0.18, 0.38],
    [5.43, 0.1, 0.28],
  ],
  // 手持ちの真鍮の鐘（カラン。倍音が整数倍からずれていて、金属らしく濁る）
  hand: [
    [1, 1, 1],
    [1.51, 0.35, 0.5],
    [2.32, 0.6, 0.55],
    [2.94, 0.45, 0.42],
    [4.18, 0.3, 0.3],
    [5.6, 0.18, 0.2],
    [7.1, 0.1, 0.14],
  ],
  // 教会の大きな鐘（うなり・短三度・五度・オクターブ。UR や大当たりの「ゴーン」）
  church: [
    [0.5, 0.55, 1.4],
    [1, 1, 1],
    [1.2, 0.4, 0.75],
    [1.5, 0.3, 0.6],
    [2, 0.5, 0.55],
    [2.51, 0.22, 0.4],
    [3.01, 0.14, 0.3],
  ],
  // 金属の受け皿（カン）
  tray: [
    [1, 1, 1],
    [1.59, 0.55, 0.6],
    [2.34, 0.4, 0.45],
    [3.21, 0.28, 0.3],
    [4.47, 0.15, 0.2],
  ],
}

interface BellOptions {
  at?: number // 何秒後に打つか
  dur?: number // いちばん長く残る倍音が消えるまでの秒数（の目安）
  gain?: number // 基音の音量。倍音を足すと、ピークはこの 1.5〜2 倍くらいになる
  pan?: number
  reverb?: number
  kind?: BellKind
  click?: number // 打った瞬間の「カッ」の強さ（0〜1）
}

// 鐘・ベルを 1 回打つ。倍音ごとに正弦波を重ね、打つたびに倍音をわずかにずらす（毎回同じ響きにしない）
function bell(freq: number, o: BellOptions = {}): void {
  const ctx = audio()
  if (!ctx) return
  const t0 = ctx.currentTime + (o.at ?? 0)
  const dur = o.dur ?? 1.2
  const gain = o.gain ?? 0.06
  const out = outlet(ctx, o.pan ?? 0, o.reverb ?? 0.3)
  out.gain.value = gain
  for (const [ratio, amp, decay] of BELLS[o.kind ?? 'glass']) {
    const f = freq * ratio * cents(5)
    if (f > 15000) continue
    const osc = ctx.createOscillator()
    osc.frequency.value = f
    const env = ctx.createGain()
    const end = t0 + Math.max(0.05, dur * decay)
    env.gain.setValueAtTime(0.0001, t0)
    env.gain.exponentialRampToValueAtTime(amp, t0 + 0.002)
    env.gain.exponentialRampToValueAtTime(0.0001, end)
    osc.connect(env).connect(out)
    osc.start(t0)
    osc.stop(end + 0.02)
  }
  if (o.click) {
    engine.noise({ at: o.at, dur: 0.018, gain: gain * o.click, attack: 0.001, filter: { type: 'highpass', freq: 3500 }, pan: o.pan })
  }
}

// ---- 金管・合唱 ----

interface BrassOptions {
  at?: number
  dur?: number
  gain?: number // 和音全体の大きさ
  pan?: number
  reverb?: number
  bright?: number // 明るさ（1 が標準。上げるとフィルタが開く）
}

// 金管っぽい和音。少しずらしたノコギリ波を 2 本ずつ重ね、吹いた瞬間に開いて落ち着くローパスに通す。
// 音程はわずかに下からしゃくり上げる（ラッパらしさ）
function brass(freqs: readonly number[], o: BrassOptions = {}): void {
  const ctx = audio()
  if (!ctx) return
  const t0 = ctx.currentTime + (o.at ?? 0)
  const dur = o.dur ?? 0.4
  const bright = o.bright ?? 1
  const peak = (o.gain ?? 0.1) / Math.sqrt(freqs.length * 2)
  const out = outlet(ctx, o.pan ?? 0, o.reverb ?? 0.25)
  const lp = ctx.createBiquadFilter()
  lp.type = 'lowpass'
  lp.Q.value = 1.4
  lp.frequency.setValueAtTime(500, t0)
  lp.frequency.exponentialRampToValueAtTime(4200 * bright, t0 + 0.04)
  lp.frequency.exponentialRampToValueAtTime(1800 * bright, t0 + 0.04 + Math.min(0.3, dur))
  const amp = ctx.createGain()
  amp.gain.setValueAtTime(0.0001, t0)
  amp.gain.exponentialRampToValueAtTime(peak, t0 + 0.02)
  amp.gain.setTargetAtTime(peak * 0.72, t0 + 0.05, 0.1)
  amp.gain.setTargetAtTime(0.0001, t0 + dur, 0.08)
  lp.connect(amp).connect(out)
  for (const f of freqs) {
    for (const c of [-7, 7]) {
      const osc = ctx.createOscillator()
      osc.type = 'sawtooth'
      osc.frequency.value = f
      osc.detune.setValueAtTime(c - 35, t0)
      osc.detune.linearRampToValueAtTime(c + rnd(-3, 3), t0 + 0.05)
      osc.connect(lp)
      osc.start(t0)
      osc.stop(t0 + dur + 0.6)
    }
  }
}

interface ChoirOptions {
  at?: number
  dur?: number
  gain?: number // ピークのおおよその大きさ
  attack?: number
  reverb?: number
}

// 合唱のような「あー」。1 音につき 3 声のずらしたノコギリ波を、母音「あ」の響き（フォルマント）に通し、ゆっくり震わせる
function choir(freqs: readonly number[], o: ChoirOptions = {}): void {
  const ctx = audio()
  if (!ctx) return
  const t0 = ctx.currentTime + (o.at ?? 0)
  const dur = o.dur ?? 2
  const attack = Math.min(o.attack ?? 0.3, dur * 0.5)
  const peak = o.gain ?? 0.08
  const reverb = o.reverb ?? 0.5
  const out = outlet(ctx, 0, reverb)
  // ローパスで角を取り、「あ」の共鳴する帯域（750・1150・2700Hz あたり）を持ち上げる
  const lp = ctx.createBiquadFilter()
  lp.type = 'lowpass'
  lp.frequency.value = 3200
  lp.Q.value = 0.5
  let tail: AudioNode = lp
  for (const [f, db, q] of [
    [750, 9, 2.5],
    [1150, 7, 3],
    [2700, 5, 4],
  ] as const) {
    const pk = ctx.createBiquadFilter()
    pk.type = 'peaking'
    pk.frequency.value = f
    pk.gain.value = db
    pk.Q.value = q
    tail = tail.connect(pk)
  }
  const amp = ctx.createGain()
  amp.gain.setValueAtTime(0.0001, t0)
  amp.gain.exponentialRampToValueAtTime(peak, t0 + attack)
  amp.gain.setValueAtTime(peak, t0 + Math.max(attack, dur * 0.55))
  amp.gain.exponentialRampToValueAtTime(0.0001, t0 + dur)
  tail.connect(amp).connect(out)
  // 声の震え。速さの違う 2 つの揺れを交互に割り当てて、全員がそろって揺れないようにする
  const vib = [5.1, 5.9].map((rate) => {
    const lfo = ctx.createOscillator()
    lfo.frequency.value = rate
    const depth = ctx.createGain()
    depth.gain.value = 10
    lfo.connect(depth)
    lfo.start(t0)
    lfo.stop(t0 + dur + 0.05)
    return depth
  })
  const each = 1 / Math.sqrt(freqs.length * 3) / 3 // 共鳴の持ち上げ（最大 +9dB）の分を見込んで下げておく
  let k = 0
  for (const f of freqs) {
    for (const c of [-13, 0, 12]) {
      const osc = ctx.createOscillator()
      osc.type = 'sawtooth'
      osc.frequency.value = f
      osc.detune.value = c + rnd(-4, 4)
      vib[k++ % 2].connect(osc.detune)
      const g = ctx.createGain()
      g.gain.value = each
      osc.connect(g).connect(lp)
      osc.start(t0)
      osc.stop(t0 + dur + 0.05)
    }
  }
  // 息の成分（ほんの少し）
  engine.noise({ at: o.at, dur, gain: peak * 0.12, attack, filter: { type: 'bandpass', freq: 1200, q: 1 }, reverb })
}

// ---- きらめき ----

interface SparkleOptions {
  at?: number
  root?: number // いちばん低い音（MIDI）
  count?: number
  gap?: number // 粒の間隔（秒）
  gain?: number
  dur?: number
  dir?: 1 | -1 // 1 = 駆け上がる、-1 = 降りてくる
  spread?: number // 左右への広がり（0〜1）
}

// シャララ: 五音音階のベルを速く連ね、左から右へ散らす
function sparkle(o: SparkleOptions = {}): void {
  const count = o.count ?? 8
  const gap = o.gap ?? 0.045
  const spread = o.spread ?? 0.7
  for (let i = 0; i < count; i++) {
    const step = o.dir === -1 ? count - 1 - i : i
    const pan = count > 1 ? spread * ((i / (count - 1)) * 2 - 1) : 0
    bell(hz(penta(o.root ?? 84, step)), {
      at: (o.at ?? 0) + (i + rnd(-0.2, 0.2)) * gap, // 揺らすのは 1 間隔の 2 割まで（順番が入れ替わらないように）
      dur: o.dur ?? 0.9,
      gain: (o.gain ?? 0.04) * rnd(0.75, 1),
      pan,
      reverb: 0.45,
    })
  }
}

// 金貨がこぼれるようなきらめき（高いベルを、ばらばらの間隔と高さで）
function coins(at: number, count: number, gain: number): void {
  let t = at
  for (let i = 0; i < count; i++) {
    t += rnd(0.025, 0.07)
    bell(rnd(2600, 4800), { at: t, dur: rnd(0.3, 0.6), gain: gain * rnd(0.5, 1), pan: rnd(-0.6, 0.6), reverb: 0.35 })
  }
}

// ---- カード・リーチ・ビンゴ ----

// 穴が開く: 打った瞬間に音程が落ちる「ぽん」と、紙を抜く「パチ」、小さな「きらっ」。何度も鳴るので、毎回わずかに高さを変える
function stamp(): void {
  if (!audio()) return
  const k = cents(35)
  engine.tone(1050 * k, { dur: 0.08, slide: 360 * k, gain: 0.15, attack: 0.002 })
  engine.tone(2100 * k, { dur: 0.04, slide: 900 * k, gain: 0.03, attack: 0.001 })
  engine.noise({ dur: 0.022, gain: 0.06, attack: 0.001, filter: { type: 'bandpass', freq: 3200, q: 1.4 } })
  bell(hz(96) * k, { at: 0.015, dur: 0.4, gain: 0.03, reverb: 0.2 })
}

// リーチ: 駆け上がる「ピロリ」と、震えながら伸びる最後の音。2 本以上なら前振り・金管・高いベルを足して大きく
function reach(lines: number): void {
  if (!audio()) return
  const big = lines >= 2
  const t = big ? 0.28 : 0
  if (big) {
    engine.noise({ dur: 0.3, gain: 0.12, attack: 0.26, release: 0.04, filter: { type: 'bandpass', freq: 450, to: 5200, q: 1.1 } })
    engine.tone(120, { at: t, dur: 0.35, slide: 48, gain: 0.18, attack: 0.002 })
  }
  const notes = big ? [76, 81, 85, 88, 93] : [76, 81, 88]
  notes.forEach((m, i) => {
    const last = i === notes.length - 1
    const at = t + i * 0.065
    const dur = last ? (big ? 0.9 : 0.55) : 0.1
    const vibrato = last ? { rate: 7, depth: 22 } : undefined
    const pan = -0.25 + i * 0.12
    engine.tone(hz(m), { at, dur, type: 'square', gain: 0.045, filter: { type: 'lowpass', freq: 3400 }, vibrato, reverb: 0.2, pan })
    engine.tone(hz(m) * 2, { at, dur: dur * 0.7, type: 'triangle', gain: 0.02, vibrato, reverb: 0.2, pan })
  })
  if (big) {
    brass([hz(57), hz(61), hz(64), hz(69)], { at: t + 0.3, dur: 0.75, gain: 0.12 })
    bell(hz(93), { at: t + 0.3, dur: 1.4, gain: 0.05, reverb: 0.4 })
  }
}

// 自分のビンゴ: ドン！ → タタタ・ターン！（金管）→ きらめきとシンバルの余韻
function bingo(): void {
  if (!audio()) return
  engine.tone(110, { dur: 0.6, slide: 42, gain: 0.2, attack: 0.002 })
  engine.noise({ dur: 2.2, gain: 0.045, attack: 0.004, release: 2.1, filter: { type: 'highpass', freq: 5500 }, reverb: 0.35 })
  ;[0.02, 0.13, 0.24].forEach((at) => brass([hz(67), hz(55)], { at, dur: 0.08, gain: 0.08, bright: 1.1 }))
  brass([hz(60), hz(64), hz(67), hz(72), hz(76)], { at: 0.36, dur: 1.4, gain: 0.13, bright: 1.15 })
  engine.tone(hz(48), { at: 0.36, dur: 1.4, type: 'triangle', gain: 0.08, attack: 0.01, release: 0.6 })
  sparkle({ at: 0.4, root: 84, count: 10, gap: 0.04, gain: 0.035 })
  bell(hz(96), { at: 0.8, dur: 1.6, gain: 0.04, reverb: 0.5 })
}

// ---- 手元のあおり ----
// 段階: 0 青（静か）、1 緑、2 赤、3 金、4 虹（自分のビンゴ確定）。
// 途中で何度か呼ばれる aoriPulse は、回を重ねるたびに全音ずつ上がって高まる（aoriStart で数え直す）

let pulses = 0

function aoriStart(tier: Tier): void {
  if (!audio()) return
  pulses = 0
  switch (tier) {
    case 0:
      // 青: ほとんど気づかない「ふっ」
      engine.noise({ dur: 0.25, gain: 0.06, attack: 0.08, filter: { type: 'lowpass', freq: 1400, to: 500 } })
      break
    case 1:
      // 緑: ピロリン（軽い予告）
      engine.noise({ dur: 0.3, gain: 0.05, attack: 0.12, filter: { type: 'bandpass', freq: 1800, to: 6000, q: 1.5 } })
      ;[84, 88, 91].forEach((m, i) => bell(hz(m), { at: 0.05 + i * 0.06, dur: 0.7, gain: 0.05, pan: -0.3 + i * 0.3, reverb: 0.3 }))
      break
    case 2:
      // 赤: 吸い込んでから「ジャン！」。減七の和音で、不穏に期待を高める
      engine.noise({ dur: 0.24, gain: 0.1, attack: 0.22, release: 0.02, filter: { type: 'bandpass', freq: 500, to: 3500, q: 1 } })
      engine.tone(95, { at: 0.22, dur: 0.32, slide: 45, gain: 0.16, attack: 0.002 })
      brass([hz(57), hz(60), hz(63), hz(66)], { at: 0.22, dur: 0.5, gain: 0.1 })
      break
    case 3:
      // 金: キュイーン（震えながら駆け上がる）→ 金の和音と鐘、きらめき
      engine.tone(620, { dur: 0.42, slide: 2600, type: 'square', gain: 0.03, filter: { type: 'lowpass', freq: 4000 }, vibrato: { rate: 18, depth: 35 } })
      engine.tone(1240, { dur: 0.42, slide: 5200, gain: 0.02, vibrato: { rate: 18, depth: 35 } })
      engine.tone(100, { at: 0.42, dur: 0.4, slide: 42, gain: 0.16, attack: 0.002 })
      brass([hz(60), hz(64), hz(67), hz(72)], { at: 0.42, dur: 0.7, gain: 0.11, bright: 1.15 })
      bell(hz(84), { at: 0.42, dur: 1.2, gain: 0.04, kind: 'hand', reverb: 0.35 })
      sparkle({ at: 0.46, root: 91, count: 5, gain: 0.025 })
      break
    case 4: {
      // 虹（確定）: キュ・キュ・キュイーン → 合唱の和音と、両側に広がるきらめき
      ;[0, 0.11, 0.22].forEach((at, i) => {
        const last = i === 2
        const f = 880 * (1 + i * 0.12)
        const dur = last ? 0.5 : 0.08
        const vibrato = last ? { rate: 20, depth: 30 } : undefined
        engine.tone(f, { at, dur, slide: f * (last ? 4 : 2), type: 'square', gain: 0.03, filter: { type: 'lowpass', freq: 4500 }, vibrato })
        engine.tone(f * 2, { at, dur, slide: f * (last ? 8 : 4), gain: 0.015, vibrato })
      })
      const t = 0.72
      engine.tone(110, { at: t, dur: 0.6, slide: 38, gain: 0.16, attack: 0.002 })
      choir([hz(60), hz(64), hz(67), hz(71), hz(74)], { at: t, dur: 2.0, gain: 0.08, attack: 0.15 })
      brass([hz(72), hz(76), hz(79)], { at: t, dur: 0.6, gain: 0.08, bright: 1.2 })
      sparkle({ at: t + 0.03, root: 84, count: 12, gap: 0.035, gain: 0.03 })
      sparkle({ at: t + 0.5, root: 96, count: 8, gap: 0.05, gain: 0.02, dir: -1 })
      engine.noise({ at: t, dur: 1.8, gain: 0.025, attack: 0.3, release: 1.2, filter: { type: 'highpass', freq: 7500 }, reverb: 0.5 })
      break
    }
  }
}

function aoriPulse(tier: Tier): void {
  if (!audio()) return
  const n = Math.min(pulses++, 7)
  const up = Math.pow(2, (n * 2) / 12)
  if (tier >= 2) engine.tone(95, { dur: 0.16, slide: 45, gain: 0.07 + tier * 0.02, attack: 0.004 }) // 鼓動
  switch (tier) {
    case 0:
      engine.tone(1500 * up, { dur: 0.03, gain: 0.015, attack: 0.002 })
      break
    case 1:
      engine.tone(hz(76) * up, { dur: 0.16, type: 'triangle', gain: 0.045, reverb: 0.2 })
      engine.tone(hz(83) * up, { at: 0.07, dur: 0.14, type: 'triangle', gain: 0.03, reverb: 0.2 })
      break
    case 2: {
      // 半音でぶつかる 2 音（緊張）
      const filter: FilterSpec = { type: 'lowpass', freq: 1800 }
      engine.tone(hz(64) * up, { dur: 0.24, type: 'square', gain: 0.03, filter, attack: 0.004, pan: -0.2 })
      engine.tone(hz(65) * up, { dur: 0.24, type: 'square', gain: 0.022, filter, attack: 0.004, pan: 0.2 })
      engine.noise({ dur: 0.12, gain: 0.04, attack: 0.002, filter: { type: 'bandpass', freq: 2500 * up, q: 3 } })
      break
    }
    case 3:
      bell(hz(84) * up, { dur: 0.7, gain: 0.035, kind: 'hand', reverb: 0.3 })
      bell(hz(91) * up, { at: 0.06, dur: 0.6, gain: 0.03, reverb: 0.3 })
      engine.noise({ dur: 0.35, gain: 0.015, attack: 0.05, filter: { type: 'highpass', freq: 7000 }, reverb: 0.3 })
      break
    case 4: {
      // 虹は確定なので、緊張ではなく明るい和音で高める
      const base = 72 + n * 2
      ;[0, 4, 7, 12].forEach((iv, i) =>
        engine.tone(hz(base + iv), { at: i * 0.012, dur: 0.35, type: 'triangle', gain: 0.03, reverb: 0.35, pan: -0.3 + i * 0.2 }),
      )
      sparkle({ at: 0.05, root: base + 12, count: 3, gap: 0.04, gain: 0.025 })
      break
    }
  }
}

function aoriSuccess(tier: Tier): void {
  if (!audio()) return
  switch (tier) {
    case 0:
      bell(hz(84), { dur: 0.5, gain: 0.04, kind: 'tube' })
      break
    case 1:
      // ピンポン↑ ときらめき
      bell(hz(84), { dur: 0.8, gain: 0.06, kind: 'tube' })
      bell(hz(91), { at: 0.1, dur: 1.0, gain: 0.06, kind: 'tube' })
      sparkle({ at: 0.15, root: 96, count: 4, gain: 0.025 })
      break
    case 2:
      engine.tone(100, { dur: 0.4, slide: 45, gain: 0.16, attack: 0.002 })
      brass([hz(60), hz(64), hz(67), hz(72)], { dur: 0.55, gain: 0.12, bright: 1.1 })
      sparkle({ at: 0.08, root: 84, count: 6, gain: 0.03 })
      break
    case 3:
      // 金: タ・ターン！ と、こぼれる金貨
      engine.tone(90, { dur: 0.5, slide: 40, gain: 0.18, attack: 0.002 })
      engine.noise({ dur: 1.4, gain: 0.035, attack: 0.004, release: 1.3, filter: { type: 'highpass', freq: 5500 }, reverb: 0.35 })
      brass([hz(67), hz(55)], { dur: 0.09, gain: 0.08 })
      brass([hz(60), hz(64), hz(67), hz(72)], { at: 0.12, dur: 0.9, gain: 0.13, bright: 1.2 })
      coins(0.15, 14, 0.03)
      break
    case 4:
      // 虹（ビンゴ確定の成就）: 合唱・金管・鐘・きらめきを重ねて、いちばん華やかに
      engine.tone(110, { dur: 0.8, slide: 36, gain: 0.18, attack: 0.002 })
      engine.noise({ dur: 2.4, gain: 0.04, attack: 0.004, release: 2.3, filter: { type: 'highpass', freq: 5000 }, reverb: 0.45 })
      brass([hz(60), hz(64), hz(67), hz(72), hz(76)], { dur: 1.2, gain: 0.12, bright: 1.25 })
      choir([hz(60), hz(67), hz(72), hz(76), hz(79)], { at: 0.05, dur: 2.6, gain: 0.07, attack: 0.25 })
      bell(hz(72), { at: 0.05, dur: 2.6, gain: 0.05, kind: 'church', reverb: 0.5 })
      sparkle({ at: 0.1, root: 84, count: 14, gap: 0.032, gain: 0.03 })
      sparkle({ at: 0.75, root: 96, count: 10, gap: 0.045, gain: 0.02, dir: -1 })
      break
  }
}

// 確変失敗: 「ひゅるるる…ぽすっ」。口笛のような音が、震えを大きくしながら落ちていき、柔らかいところに落ちる。
// がっかりはするが、少しおどけていて、何度聞いても嫌にならない軽さにする（毎回少し違う高さから落ちる）
function aoriFail(): void {
  const ctx = audio()
  if (!ctx) return
  const t0 = ctx.currentTime
  const k = cents(80)
  const fall = 0.72 // 落ちきるまでの秒数
  const out = outlet(ctx, 0, 0.18)
  const whistle = ctx.createOscillator()
  whistle.frequency.setValueAtTime(1500 * k, t0)
  whistle.frequency.exponentialRampToValueAtTime(1250 * k, t0 + 0.14) // 一瞬ためてから
  whistle.frequency.exponentialRampToValueAtTime(240 * k, t0 + fall)
  // 「るるる」: 落ちるほど速く大きく震える
  const lfo = ctx.createOscillator()
  lfo.frequency.setValueAtTime(6, t0)
  lfo.frequency.linearRampToValueAtTime(11, t0 + fall)
  const depth = ctx.createGain()
  depth.gain.setValueAtTime(8, t0)
  depth.gain.linearRampToValueAtTime(110, t0 + fall)
  lfo.connect(depth).connect(whistle.detune)
  const amp = ctx.createGain()
  amp.gain.setValueAtTime(0.0001, t0)
  amp.gain.exponentialRampToValueAtTime(0.085, t0 + 0.04)
  amp.gain.setValueAtTime(0.085, t0 + fall * 0.55)
  amp.gain.exponentialRampToValueAtTime(0.0001, t0 + fall + 0.04)
  whistle.connect(amp).connect(out)
  whistle.start(t0)
  whistle.stop(t0 + fall + 0.1)
  lfo.start(t0)
  lfo.stop(t0 + fall + 0.1)
  engine.noise({ dur: fall, gain: 0.03, attack: 0.05, filter: { type: 'bandpass', freq: 3000 * k, to: 500 * k, q: 3 } }) // 息
  // ぽすっ
  engine.tone(180 * k, { at: fall, dur: 0.15, slide: 70, gain: 0.12, attack: 0.003 })
  engine.noise({ at: fall, dur: 0.1, gain: 0.12, attack: 0.002, filter: { type: 'lowpass', freq: 900, to: 260 } })
  // ぷしゅ…（気の抜けた小さな余韻）
  engine.noise({ at: fall + 0.08, dur: 0.32, gain: 0.03, attack: 0.04, filter: { type: 'bandpass', freq: 1700, to: 600, q: 1.8 } })
}

export const eventSfx: EventSfx = {
  stamp,
  reach,
  bingo,
  aoriStart,
  aoriPulse,
  aoriSuccess,
  aoriFail,
}
