import type { Beat, MachineStyle, Tier } from '../core/show'
import type { LiveSettings } from './wire'

// 権威（本番はサーバー、デモはブラウザ内）から画面へ流れるメッセージ。
// 全員宛てに配るのは共通の事実だけで、個人のカードの状態は各端末が手元で計算する。
// 「本人宛て」と書いた項目は、本番では全員宛てとは別に、その人にだけ送る
//
// 2026-11-27 から、単純なビンゴにした。番号を引いて、ビンゴした人を順番に記録するだけ。
// 景品はアプリでは決めない（会場で渡す）。モグラ撃退・景品パック・上位チャレンジ・ラストワン争奪・ダブルチャンス・虹玉はやめた
// （前の版は git のタグ full-features にある）

// reception: 受付中。playing: ゲーム中。done: 終わった（ビンゴした人が景品の数に届いた、または番号が尽きた）
export type Phase = 'reception' | 'playing' | 'done'

export interface Totals {
  size: number
  reachHolders: number
  winners: number // ビンゴした人数
  prizes: number // 景品の数。ビンゴした人がこの数に届いたら、ゲームは終わり
  prizesLeft: number // 景品の残り（prizes − winners。0 より小さくはしない）
  remaining: number // 残りの番号の数
  hitsLeft: number // 残りの番号のうち、出せば誰かがビンゴになる番号の数
  drawCount: number
  tampered: boolean // デモの操作で抽選順を変えた
  phase: Phase
}

// 名前の一覧の 1 人。本番では idx（参加者の番号）を付けて配り、受け取った端末が isMe（自分かどうか）を決める
export interface Who {
  name: string
  isMe: boolean
  idx?: number
}

// 本番で、途中から入った（つなぎ直した）端末に渡す、いまの状態。デモでは付かない
export interface LiveState {
  count: number // 参加人数
  mask: number // 自分のカードの開いたマス
  rank: number // ビンゴした順番（まだなら 0）。同じ番号でそろった人は同じ順番
  ties: number // 自分と同じ番号でそろった人数（自分を含む。まだなら 0）
  phase: Phase
}

export type Msg =
  | {
      type: 'snapshot'
      seed: string
      size: number
      me: { idx: number; cardNo: number; name: string }
      drawn: number[]
      deckHash: string
      totals: Totals
      live?: LiveState // 本人宛て（大画面・主催には count と phase だけが意味を持つ）
    }
  // 主催の端末だけに送る、進行の状態（本番）。デモの主催コンソールは、権威を直接見ている
  | {
      type: 'host'
      phase: Phase
      busy: boolean // 抽選の最中（「次へ」は効かない）
      step: string // 進行の位置（phase と段階を合わせた文字列）。「次へ」に from として付けて送り返す
      auto: boolean
      players: number // 参加した人数（仮想の参加者を含む）
      bots: number // そのうち、リハーサル用の仮想の参加者
      connected: number // いまつながっている端末の数
      drawCount: number
      deckHash: string
      settings: LiveSettings // いまの景品の数（やり直しの窓に出す）
    }
  | { type: 'joined'; count: number; meJoined: boolean } // meJoined は本人宛て
  // この 1 球で、ビンゴした人が景品の数に届く（ゲームが終わる）ことの知らせ。期待度の予告ではなく、事実の知らせ
  | { type: 'finalBall'; prizesLeft: number; durationMs: number }
  | {
      type: 'drawScheduled'
      drawNo: number
      style: MachineStyle // 抽選機の回し方の型（大画面とスマホで着地をそろえる）
      revealAt: number // 番号が出る時刻（ms）。どの回も同じ長さ
      beats: Beat[] // 大画面の抽選機の拍（期待度の予告は入らない。スマホは、番号が見える瞬間を合わせるのに使う）
      // 本人宛て: 自分のカードにとっての段階（期待度はスマホだけに出す）と、その段階で作った拍
      personal: { tier: Tier; waiting: string[]; beats: Beat[] }
    }
  | {
      type: 'numberRevealed'
      drawNo: number
      n: number
      label: string
      hits: number
      newReach: number
      moreReach: number
      newBingo: number
      rank: number // この番号でそろった人の順番（同じ番号の人は同じ順番。newBingo が 0 なら 0）
      names: Who[] // この番号でそろった人。大画面に出すのは 12 人まで
      totals: Totals
      resultMs: number
    }
  | { type: 'bulkDrawn'; numbers: number[]; totals: Totals }
  | { type: 'idle'; totals: Totals }
  | { type: 'gameOver'; totals: Totals }
  | { type: 'notice'; text: string }

export type MsgOf<T extends Msg['type']> = Extract<Msg, { type: T }>

// 端末（スマホ）から権威へのコマンド。単純なビンゴでは、参加者の操作はない（join は、受け口が数えるためだけのもの）
export type PhoneCommand = { type: 'join' }
