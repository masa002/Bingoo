import qrcode from 'qrcode-generator'
import { ApiError, type Api, type Link, type LinkState } from '../net/link'
import type { Msg, MsgOf, Phase, Totals } from '../net/protocol'
import { apiBase, connect, createApi } from '../net/remote'
import { SETTINGS_LIMITS, type CreateRes, type LiveSettings, type LoginRes, type ResultRow } from '../net/wire'
import { esc, fmt, h, q } from '../ui/dom'
import './host.css'

// 本番の主催の画面。「ゲームを作る」（?host）と「主催コンソール」（?g=CODE&view=host）。
// 主催コンソールは、当日の司会が緊張した状態で使う。いま何が起きていて、次に何を押せばいいかを、
// いちばん上の 1 行と 1 つのボタンで伝える。言葉は、デモの主催コンソール（src/ui/host.ts）に合わせてある

// ---- 共通の道具 -------------------------------------------------------------

const NET_ERROR = 'サーバーにつながりません。少し待って、もう一度ためしてください'

function say(e: unknown): string {
  return e instanceof ApiError && e.message ? e.message : NET_ERROR
}

// ログインのトークンは、タブを閉じたら消える場所に置く（共用の PC に残さない）
const tokenKey = (code: string) => `bingoo:host:${code}`
function load<T>(store: () => Storage, key: string): T | null {
  try {
    const text = store().getItem(key)
    return text ? (JSON.parse(text) as T) : null
  } catch {
    return null // プライベートブラウズなどで使えないときは、控えなしで動く
  }
}

function save(store: () => Storage, key: string, value: unknown): void {
  try {
    if (value === null) store().removeItem(key)
    else store().setItem(key, JSON.stringify(value))
  } catch {
    // 置けなくても、画面は動く
  }
}

const session = () => sessionStorage

// 3 つの画面の URL
function urlsOf(code: string): { join: string; stage: string; host: string } {
  const base = `${location.origin}${location.pathname}?g=${encodeURIComponent(code)}`
  return { join: base, stage: `${base}&view=stage`, host: `${base}&view=host` }
}

// QR は、白地に黒で描く（濃紺の背景のままだと、読み取れないカメラがある）。まわりの余白は 4 マス
function qrSvg(text: string, label: string): string {
  const qr = qrcode(0, 'M')
  qr.addData(text)
  qr.make()
  const n = qr.getModuleCount()
  const pad = 4
  let d = ''
  for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) if (qr.isDark(r, c)) d += `M${c + pad} ${r + pad}h1v1h-1z`
  const size = n + pad * 2
  return `<svg class="lh-qr" viewBox="0 0 ${size} ${size}" role="img" aria-label="${esc(label)}" shape-rendering="crispEdges"><rect width="${size}" height="${size}" fill="#fff"/><path d="${d}" fill="#000"/></svg>`
}

async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text)
    return true
  } catch {
    // http（暗号化なし）で開いているときなどは、古いやり方で試す
    const ta = h('textarea')
    ta.value = text
    ta.style.cssText = 'position:fixed;opacity:0'
    document.body.append(ta)
    ta.select()
    let ok = false
    try {
      ok = document.execCommand('copy')
    } catch {
      ok = false
    }
    ta.remove()
    return ok
  }
}

// data-copy の付いたボタンを、コピーのボタンにする。押せたことが分かるように、少しの間だけ言葉を変える
function bindCopy(root: HTMLElement): void {
  root.addEventListener('click', (e) => {
    const btn = (e.target as HTMLElement).closest<HTMLButtonElement>('[data-copy]')
    if (!btn) return
    void copyText(btn.dataset.copy ?? '').then((ok) => {
      btn.textContent = ok ? 'コピーしました' : 'コピーできませんでした'
      btn.classList.toggle('done', ok)
      setTimeout(() => {
        btn.textContent = 'コピー'
        btn.classList.remove('done')
      }, 1600)
    })
  })
  // URL の欄は、押したら全部選ぶ（コピーのボタンが効かない環境でも、手で写せるように）
  root.addEventListener('focusin', (e) => {
    const input = e.target as HTMLElement
    if (input instanceof HTMLInputElement && input.readOnly) input.select()
  })
}

function urlRow(label: string, url: string, open: string | null): string {
  return `<div class="lh-url">
    <span>${label}</span>
    <input readonly value="${esc(url)}" aria-label="${esc(label)}" />
    <button type="button" class="lh-btn" data-copy="${esc(url)}">コピー</button>
    ${open ? `<a class="lh-btn" href="${esc(url)}" target="_blank" rel="noopener">${open}</a>` : ''}
  </div>`
}

// ---- 景品の数 ---------------------------------------------------------------
// ビンゴした人がこの数に届いたら、ゲームは終わる。だれに渡すかは会場で決めるので、アプリが持つのは数だけ

const [PRIZES_MIN, PRIZES_MAX] = SETTINGS_LIMITS.prizes
const PRIZES_INIT = 30
const PRIZE_PRESETS = [5, 10, 30, 50]

// 景品の数の欄。ゲームを作る画面と、やり直しの窓で同じものを使う
function prizesHtml(value: number): string {
  return `<div class="lh-count">
      <label>景品の数<span class="lh-num"><input type="number" inputmode="numeric" min="${PRIZES_MIN}" max="${PRIZES_MAX}" value="${value}" /> 個</span></label>
      <div class="lh-chips">${PRIZE_PRESETS.map((v) => `<button type="button" data-v="${v}">${v}</button>`).join('')}</div>
      <small>ビンゴした人がこの数になったら、ゲームは終わります</small>
    </div>`
}

// 数字のボタンを押したら、その数を入れる。欄から出たら、範囲の中の数に直して見せる
function bindPrizes(root: HTMLElement): void {
  const input = q<HTMLInputElement>(root, '.lh-count input')
  const chips = root.querySelectorAll<HTMLButtonElement>('.lh-count [data-v]')
  const mark = () => chips.forEach((b) => b.classList.toggle('on', b.dataset.v === input.value))
  input.addEventListener('input', mark)
  input.addEventListener('change', () => {
    input.value = String(readPrizes(root))
    mark()
  })
  chips.forEach((b) =>
    b.addEventListener('click', () => {
      input.value = b.dataset.v ?? ''
      mark()
    }),
  )
  mark()
}

// 入れた数を、決まった範囲（SETTINGS_LIMITS）の整数にして読む。数でなければ、欄のはじめの値
function readPrizes(root: HTMLElement): number {
  const input = q<HTMLInputElement>(root, '.lh-count input')
  const n = Math.round(Number(input.value))
  if (!input.value.trim() || !Number.isFinite(n)) return Number(input.defaultValue) || PRIZES_INIT
  return Math.min(PRIZES_MAX, Math.max(PRIZES_MIN, n))
}

// ---- ゲームを作る（?host） --------------------------------------------------

export function mountCreate(app: HTMLElement, _params: URLSearchParams): void {
  const api = createApi(apiBase())
  const root = h('div', 'lh')
  app.replaceChildren(root)
  document.title = 'Bingoo ゲームを作る'
  bindCopy(root)

  root.innerHTML = `
    <main class="lh-card">
      <p class="lh-brand">Bingoo</p>
      <h1>ゲームを作る</h1>
      <form class="lh-form" novalidate>
        <label class="lh-field"><span>管理キー</span>
          <input type="password" name="adminKey" autocomplete="off" spellcheck="false" />
        </label>
        <div class="lh-counts">${prizesHtml(PRIZES_INIT)}</div>
        <p class="lh-note">主催コンソールに入るときは、主催キーと、認証アプリ（Google Authenticator など）に出る 6 けたの数字の両方が要ります。作ったあとに、司会をする人のスマホで認証アプリに登録します</p>
        <p class="lh-error" role="alert" hidden></p>
        <button class="lh-primary" type="submit">ゲームを作る</button>
      </form>
    </main>`

  const form = q<HTMLFormElement>(root, '.lh-form')
  const error = q(root, '.lh-error')
  const submit = q<HTMLButtonElement>(root, '.lh-primary')
  const fail = (text: string) => {
    error.textContent = text
    error.hidden = !text
  }

  bindPrizes(form)

  form.addEventListener('submit', (e) => {
    e.preventDefault()
    if (submit.disabled) return
    const adminKey = q<HTMLInputElement>(form, '[name="adminKey"]').value.trim()
    if (!adminKey) {
      fail('管理キーを入れてください')
      q<HTMLInputElement>(form, '[name="adminKey"]').focus()
      return
    }
    const settings: LiveSettings = { prizes: readPrizes(form) }
    fail('')
    // 2 回押して、ゲームを 2 つ作らないように
    submit.disabled = true
    submit.textContent = '作っています…'
    api.create({ adminKey, settings }).then(
      (res) => {
        showCreated(root, res)
      },
      (err: unknown) => {
        submit.disabled = false
        submit.textContent = 'ゲームを作る'
        fail(say(err))
      },
    )
  })
}

function showCreated(root: HTMLElement, res: CreateRes): void {
  const urls = urlsOf(res.code)
  // 認証アプリに手で入れるための文字列（QR が読めないとき）
  const secret = /[?&]secret=([^&]+)/.exec(res.totpUri)?.[1] ?? ''
  root.innerHTML = `
    <main class="lh-card">
      <p class="lh-brand">Bingoo</p>
      <h1>ゲームができました</h1>
      <p class="lh-code">コード <b>${esc(res.code)}</b></p>
      <section class="lh-keybox">
        <h2>主催キー</h2>
        <div class="lh-secret"><code>${esc(res.hostKey)}</code><button type="button" class="lh-btn" data-copy="${esc(res.hostKey)}">コピー</button></div>
        <p class="lh-warn">主催キーが見られるのは、いまだけです。なくすと、ゲームを作り直すことになります。いま、控えてください</p>
      </section>
      <section class="lh-keybox">
        <h2>認証アプリに登録する</h2>
        <p class="lh-note">認証アプリ（Google Authenticator など）で、この QR を読み取ってください。主催コンソールに入るときに、アプリに出る 6 けたの数字が要ります</p>
        <div class="lh-totp">${qrSvg(res.totpUri, '認証アプリに登録する QR')}</div>
        ${secret ? `<p class="lh-note">読み取れないときは、この文字を入れてください</p><div class="lh-secret"><code>${esc(secret)}</code><button type="button" class="lh-btn" data-copy="${esc(secret)}">コピー</button></div>` : ''}
        <p class="lh-warn">この QR が見られるのも、いまだけです。司会をする人のスマホで、いま登録してください。もう 1 人の主催の人も、ここで一緒に登録しておくと安心です</p>
        <p class="lh-warn">主催キーと 6 けたの数字は、大画面に映したり、声に出したり、チャットに書いたりしないでください</p>
      </section>
      <h2>3 つの URL</h2>
      ${urlRow('参加用（みんなのスマホ）', urls.join, null)}
      ${urlRow('大画面用（会場のスクリーン）', urls.stage, null)}
      ${urlRow('主催用（主催コンソール）', urls.host, null)}
      <p class="lh-note">参加用の QR は、大画面と主催コンソールに出ます</p>
      <label class="lh-check lh-kept"><input type="checkbox" /> 主催キーを控えました</label>
      <button class="lh-primary" type="button" disabled>主催コンソールを開く ▶</button>
    </main>`
  root.scrollTop = 0

  // 控える前に閉じたら、主催キーは二度と出せない。チェックを付けるまでは、閉じる前に確かめる
  const kept = q<HTMLInputElement>(root, '.lh-kept input')
  const open = q<HTMLButtonElement>(root, '.lh-primary')
  const guard = (e: BeforeUnloadEvent) => e.preventDefault()
  window.addEventListener('beforeunload', guard)
  kept.addEventListener('change', () => {
    open.disabled = !kept.checked
    if (kept.checked) window.removeEventListener('beforeunload', guard)
    else window.addEventListener('beforeunload', guard)
  })
  open.addEventListener('click', () => {
    open.disabled = true
    // ログインの画面へ。認証アプリの 6 けたを入れてもらうことで、登録できたかも確かめられる
    location.assign(urls.host)
  })
}

// ---- 主催コンソール（?g=CODE&view=host） ------------------------------------

export function mountHost(app: HTMLElement, params: URLSearchParams): void {
  const code = (params.get('g') ?? '').trim()
  const api = createApi(apiBase())
  const root = h('div', 'lh')
  app.replaceChildren(root)
  document.title = `Bingoo 主催コンソール ${code}`
  bindCopy(root)

  // 主催コンソールに入れないときの知らせ。次にできることを 1 つだけ添える
  const message = (text: string, then: 'wait' | 'retry' | 'create') => {
    root.innerHTML = `
      <main class="lh-card lh-narrow">
        <p class="lh-brand">Bingoo</p>
        <h1>主催コンソール</h1>
        <p class="lh-lead">${esc(text)}</p>
        ${then === 'retry' ? '<button class="lh-primary" type="button">もう一度ためす</button>' : then === 'create' ? `<a class="lh-btn" href="${esc(location.pathname)}?host">新しいゲームを作る</a>` : ''}
      </main>`
    root.querySelector('.lh-primary')?.addEventListener('click', start)
  }

  let totp = false // 主催のログインに、認証アプリの 6 けたも要る（ゲームの状態から分かる）
  const login = (note: string) => showLogin(root, api, code, totp, note, enter)

  const enter = (auth: LoginRes) => {
    // つなぐときに付けるトークン。コンソールの中でログインし直したら、ここを書き換える
    // （Link は、つなぎ直すたびにこの token を読む。書き換えておけば、そのあとのつなぎ直しが断られない）
    const opts = { api: apiBase(), code, role: 'host' as const, token: auth.token }
    const link = connect(opts)
    const relogin = (res: LoginRes) => {
      save(session, tokenKey(code), res)
      opts.token = res.token
    }
    const view: HostConsole = new HostConsole(root, api, link, code, { ...auth, totp }, relogin, (why) => {
      view.destroy()
      link.close()
      // 接続そのものが認証で断られた（つなぎ直しで断られた、など）。コンソールは使えないので、ログインからやり直す
      if (why === 'auth') {
        save(session, tokenKey(code), null)
        login('もう一度ログインしてください')
      } else if (why === 'closed') message('このゲームは終わりました', 'create')
      else message('別の画面でつないだので、この画面は止めました', 'retry')
    })
  }

  function start(): void {
    if (!code) return message('このゲームは見つかりません', 'create')
    message('確かめています…', 'wait')
    api.state(code).then(
      (state) => {
        if (!state) return message('このゲームは見つかりません', 'create')
        totp = state.totp
        const saved = load<LoginRes>(session, tokenKey(code))
        if (saved?.token && saved.expiresAt > Date.now()) enter(saved)
        else login('')
      },
      (err: unknown) => message(say(err), 'retry'),
    )
  }
  start()
}

// ログインの欄（主催キーと、認証アプリの 6 けた）。ログインの画面と、コンソールの中でログインし直す窓で同じものを使う
function loginFieldsHtml(totp: boolean): string {
  return `<label class="lh-field"><span>主催キー</span>
          <input type="password" name="hostKey" autocomplete="current-password" spellcheck="false" />
        </label>
        ${
          totp
            ? `<label class="lh-field"><span>認証アプリの 6 けたの数字</span>
          <input name="totp" inputmode="numeric" autocomplete="one-time-code" maxlength="6" placeholder="000000" />
        </label>`
            : ''
        }
        <p class="lh-error" role="alert" hidden></p>`
}

// 入れた値を読む。足りなければ、知らせる文を返す
function readLogin(form: HTMLElement, totp: boolean): { hostKey: string; totp?: string } | string {
  const hostKey = q<HTMLInputElement>(form, '[name="hostKey"]').value.trim()
  const digits = (form.querySelector<HTMLInputElement>('[name="totp"]')?.value ?? '').replace(/\D/g, '')
  if (!hostKey) return '主催キーを入れてください'
  if (totp && digits.length !== 6) return '認証アプリの 6 けたの数字を入れてください'
  return { hostKey, ...(digits ? { totp: digits } : {}) }
}

function showLogin(root: HTMLElement, api: Api, code: string, totp: boolean, note: string, enter: (auth: LoginRes) => void): void {
  root.innerHTML = `
    <main class="lh-card lh-narrow">
      <p class="lh-brand">Bingoo</p>
      <h1>主催コンソール</h1>
      <p class="lh-code">コード <b>${esc(code)}</b></p>
      <form class="lh-form" novalidate>
        ${note ? `<p class="lh-lead">${note}</p>` : ''}
        ${loginFieldsHtml(totp)}
        <button class="lh-primary" type="submit">ログイン</button>
      </form>
    </main>`
  const form = q<HTMLFormElement>(root, '.lh-form')
  const key = q<HTMLInputElement>(form, '[name="hostKey"]')
  const error = q(form, '.lh-error')
  const submit = q<HTMLButtonElement>(form, '.lh-primary')
  const fail = (text: string) => {
    error.textContent = text
    error.hidden = !text
  }
  key.focus()
  form.addEventListener('submit', (e) => {
    e.preventDefault()
    if (submit.disabled) return
    const req = readLogin(form, totp)
    if (typeof req === 'string') return fail(req)
    fail('')
    submit.disabled = true
    submit.textContent = '確かめています…'
    api.login(code, req).then(
      (res) => {
        save(session, tokenKey(code), res)
        enter(res)
      },
      (err: unknown) => {
        submit.disabled = false
        submit.textContent = 'ログイン'
        fail(say(err))
      },
    )
  })
}

// カードの No.。スマホの上に出ている形（No.00042）のままにする（景品を渡すときに、見比べるだけで済むように）
function cardNoText(n: number | undefined): string {
  return typeof n === 'number' && n > 0 ? `No.${String(n).padStart(5, '0')}` : '–'
}

// ログインの期限の時刻（21:30）。今日でなければ「明日の 2:00」
function clockText(at: number): string {
  const d = new Date(at)
  const hm = `${d.getHours()}:${String(d.getMinutes()).padStart(2, '0')}`
  const day = (x: Date) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime()
  const days = Math.round((day(d) - day(new Date())) / 86_400_000)
  return days === 0 ? hm : days === 1 ? `明日の ${hm}` : `${d.getMonth() + 1}/${d.getDate()} ${hm}`
}

const CONSOLE_HTML = `
<header class="lh-top">
  <b class="lh-brand">Bingoo</b><span class="lh-tag">主催コンソール</span>
  <span class="lh-game">コード <b data-k="code"></b></span>
  <span class="lh-expiry"><span data-k="expiry"></span><button type="button" class="lh-btn lh-relogin" hidden>ログインし直す</button></span>
  <span class="lh-link" data-s="connecting">つないでいます…</span>
</header>
<div class="lh-grid">
  <div class="lh-col">
    <section class="lh-main">
      <div class="lh-status" role="status" aria-live="polite">つないでいます…</div>
      <button class="lh-next" type="button" disabled>次へ ▶</button>
      <div class="lh-under">
        <label class="lh-check lh-auto"><input type="checkbox" /> 自動進行</label>
        <span class="lh-keys">Space キーでも押せます</span>
      </div>
      <p class="lh-notice" role="alert" hidden></p>
    </section>
    <section class="lh-stats">
      <div class="lh-stat"><span>参加</span><b data-k="players">0</b><small>人</small><em data-k="bots"></em></div>
      <div class="lh-stat"><span>つながっている端末</span><b data-k="connected">–</b><small>台</small></div>
      <div class="lh-stat"><span>抽選</span><b data-k="draws">0</b><small>回</small></div>
      <div class="lh-stat"><span>景品 残り</span><b data-k="left">–</b><small data-k="leftOf">個</small></div>
      <div class="lh-stat"><span>リーチ</span><b data-k="reach">0</b><small>人</small></div>
      <div class="lh-stat"><span>ビンゴ</span><b data-k="winners">0</b><small>人</small></div>
    </section>
  </div>
  <div class="lh-col">
    <section class="lh-panel lh-share">
      <h2>参加用・大画面用の URL</h2>
      <div class="lh-share-in">
        <div class="lh-share-qr"></div>
        <div class="lh-share-urls"></div>
      </div>
    </section>
    <section class="lh-panel lh-results">
      <h2>ビンゴした人<small data-k="resultCount"></small></h2>
      <div class="lh-btns">
        <button type="button" class="lh-btn lh-reload">更新</button>
        <button type="button" class="lh-btn lh-csv" disabled>CSV で保存</button>
      </div>
      <p class="lh-note lh-results-msg">まだビンゴした人はいません</p>
      <p class="lh-warn lh-over" hidden></p>
      <div class="lh-warn lh-results-auth" hidden>
        <p>もう一度ログインすると、一覧が見られます</p>
        <button type="button" class="lh-btn lh-relogin">ログインし直す</button>
      </div>
      <div class="lh-table" hidden>
        <table>
          <thead><tr><th>順番</th><th>名前</th><th>カードの No.</th><th>そろった番号</th></tr></thead>
          <tbody></tbody>
        </table>
      </div>
    </section>
    <details class="lh-panel lh-rehearsal">
      <summary>リハーサル・やり直し</summary>
      <h3>仮想の参加者を足す<small>受付中だけ</small></h3>
      <div class="lh-btns">
        ${[30, 100, 500, 1000].map((n) => `<button type="button" class="lh-btn" data-bots="${n}">+${fmt(n)} 人</button>`).join('')}
      </div>
      <p class="lh-note">本番の前に、流れを確かめるための人です。足した人は、あとから消せません</p>
      <h3>最初からやり直す</h3>
      <div class="lh-btns"><button type="button" class="lh-btn lh-danger lh-reset">最初からやり直す…</button></div>
      <p class="lh-note">番号もビンゴした人も消して、受付からやり直します。参加している人は、そのまま残ります</p>
    </details>
    <p class="lh-hash"></p>
  </div>
</div>
<div class="lh-modal" hidden>
  <div class="lh-dialog" role="dialog" aria-modal="true" aria-labelledby="lh-dialog-title">
    <h2 id="lh-dialog-title"></h2>
    <div class="lh-dialog-body"></div>
    <div class="lh-dialog-btns">
      <button type="button" class="lh-btn lh-cancel">やめる</button>
      <button type="button" class="lh-btn lh-danger lh-ok"></button>
    </div>
  </div>
</div>
`

class HostConsole {
  private readonly el: HTMLDivElement
  private readonly cleanup: (() => void)[] = []
  private readonly timers = new Set<ReturnType<typeof setTimeout>>()

  // サーバーから届いた、いまの状態
  private host: MsgOf<'host'> | null = null
  private hostAt = -Infinity // host を受け取った時刻（つなぎ直しのあと、古い host を信じないため）
  private totals: Totals | null = null
  private phase: Phase = 'reception'
  private players = 0
  private hash = ''
  private linkState: LinkState = { status: 'connecting', transport: 'ws' }
  private ready = false // 最初の状態（snapshot か host）が届いた

  // いまの状況の 1 行。届いたメッセージごとに決める。null のときは、フェーズから決める
  private event: (() => string) | null = null

  // 主ボタンの二度押しを防ぐ
  private awaiting = false // 押した。サーバーの返事（host）を待っている
  private guardUntil = 0 // ボタンの名前が変わった直後は、少しの間だけ押せなくする
  private lastLabel = ''

  private lastStep = '' // 最後に受け取った host の進行の位置。「次へ」に付けて送る（2 人の主催が同時に押しても、2 回進まないように）

  private rows: ResultRow[] = []
  private loading = false
  private again = false
  private authLost = false // 一覧を取りに行ったら、ログインの期限が切れていた（コンソールの操作は、つながっている間は続けられる）
  private modalClose: (() => void) | null = null
  private dead = false // 片付けたあと（ログインの画面に戻ったあと）は、何も描かない

  private token: string
  private expiresAt: number
  private readonly totp: boolean

  constructor(
    root: HTMLElement,
    private readonly api: Api,
    private readonly link: Link,
    private readonly code: string,
    auth: LoginRes & { totp: boolean },
    private readonly onLogin: (res: LoginRes) => void, // コンソールの中でログインし直した
    private readonly onClosed: (why: NonNullable<LinkState['reason']>) => void,
  ) {
    this.token = auth.token
    this.expiresAt = auth.expiresAt
    this.totp = auth.totp
    this.el = h('div', 'lh-console', CONSOLE_HTML)
    root.replaceChildren(this.el)
    this.$('[data-k="code"]').textContent = code

    const urls = urlsOf(code)
    this.$('.lh-share-qr').innerHTML = `${qrSvg(urls.join, '参加用の QR')}<span>参加用の QR</span>`
    this.$('.lh-share-urls').innerHTML = urlRow('参加用（みんなのスマホ）', urls.join, null) + urlRow('大画面用（会場のスクリーン）', urls.stage, '開く')

    this.bind()
    this.cleanup.push(link.hub.subscribe((m) => this.on(m)))
    this.cleanup.push(link.onState((s) => this.onLink(s)))
    // ログインの期限の表示は、時刻で変わる（残り 2 時間を切ったら目立たせる）
    const tick = setInterval(() => this.renderExpiry(), 30_000)
    this.cleanup.push(() => clearInterval(tick))
    this.render()
    this.renderExpiry()
  }

  destroy(): void {
    this.dead = true
    for (const fn of this.cleanup) fn()
    for (const t of this.timers) clearTimeout(t)
    this.timers.clear()
  }

  private $<T extends HTMLElement = HTMLElement>(selector: string): T {
    return q<T>(this.el, selector)
  }

  private later(ms: number, fn: () => void): void {
    const t = setTimeout(() => {
      this.timers.delete(t)
      fn()
    }, ms)
    this.timers.add(t)
  }

  private listen<K extends keyof DocumentEventMap>(type: K, fn: (e: DocumentEventMap[K]) => void): void {
    document.addEventListener(type, fn)
    this.cleanup.push(() => document.removeEventListener(type, fn))
  }

  // ---- 操作 -----------------------------------------------------------------

  private bind(): void {
    this.$('.lh-next').addEventListener('click', () => this.next())

    const auto = this.$<HTMLInputElement>('.lh-auto input')
    auto.addEventListener('change', () => {
      this.link.send({ type: 'auto', on: auto.checked })
      // チェックに残ったままだと、Space がチェックの切り替えになる。Space はいつも「次へ」にしたい
      auto.blur()
    })

    this.el.querySelectorAll<HTMLButtonElement>('[data-bots]').forEach((b) =>
      b.addEventListener('click', () => {
        const count = Number(b.dataset.bots)
        // 足した人は消せない（やり直しても残る）。本番の受付で押してしまうと取り返しがつかないので、確かめる
        this.confirm({
          title: `仮想の参加者を ${fmt(count)} 人足しますか？`,
          body: '<p>足した人は、あとから消せません（最初からやり直しても残ります）。</p><p>お客さんが入る本番のゲームでは、足さないでください。</p>',
          ok: `${fmt(count)} 人足す`,
          onOk: () => this.link.send({ type: 'bots', count }),
        })
      }),
    )

    this.$('.lh-reset').addEventListener('click', () => this.askReset())
    this.$('.lh-reload').addEventListener('click', () => void this.loadResults())
    this.$('.lh-csv').addEventListener('click', () => this.saveCsv())
    this.el.querySelectorAll<HTMLButtonElement>('.lh-relogin').forEach((b) => b.addEventListener('click', () => this.relogin()))

    // Space で「次へ」（デモと同じ）。文字を打っている間と、確かめの窓が出ている間は効かせない。
    // ボタンやチェックに残ったフォーカスが Space を横取りしないように、keyup も止める
    const onSpace = (e: KeyboardEvent) => {
      if (e.code !== 'Space' || this.modalClose) return
      const t = e.target as HTMLElement
      if (t instanceof HTMLTextAreaElement || t instanceof HTMLSelectElement) return
      if (t instanceof HTMLInputElement && t.type !== 'checkbox' && !t.readOnly) return
      e.preventDefault()
      // 押しっぱなしで何度も進めない
      if (e.type === 'keydown' && !e.repeat) this.next()
    }
    this.listen('keydown', onSpace)
    this.listen('keyup', onSpace)
    this.listen('keydown', (e) => {
      if (e.key === 'Escape') this.modalClose?.()
    })

    // スマホで司会をしている間に、画面が消えて接続が切れないように（使えない端末では何もしない）
    const wake = () => {
      if (document.visibilityState === 'visible' && 'wakeLock' in navigator) navigator.wakeLock.request('screen').catch(() => {})
    }
    this.listen('visibilitychange', wake)
    this.el.addEventListener('pointerdown', wake, { once: true })
  }

  private next(): void {
    const btn = this.$<HTMLButtonElement>('.lh-next')
    if (btn.disabled) return
    // 押したときに見ていた進行の位置を付ける。サーバーは、いまの位置と違えば捨てる
    // （もう 1 人の主催が先に押していたら、こちらの 1 回は効かない。2 回進まない）
    this.link.send(this.lastStep ? { type: 'next', from: this.lastStep } : { type: 'next' })
    // 返事が来るまで押せなくする。続けて押すと、次の段階のボタン（受付のあとの「次へ」など）まで押したことになる
    this.awaiting = true
    this.later(2500, () => {
      this.awaiting = false
      this.render()
    })
    this.render()
  }

  // ---- 届いたメッセージ -----------------------------------------------------

  private onLink(s: LinkState): void {
    if (this.dead) return
    this.linkState = s
    if (s.status === 'closed') {
      // 登録したその場で呼ばれることがあるので、組み立てが終わってから知らせる
      this.later(0, () => this.onClosed(s.reason ?? 'closed'))
      return
    }
    this.render()
  }

  private on(m: Msg): void {
    if (this.dead) return
    if ('totals' in m) {
      this.totals = m.totals
      this.phase = m.totals.phase
    }
    const n = (x: number) => fmt(x)
    switch (m.type) {
      case 'snapshot':
        // つないだ直後か、最初からやり直したとき。やり直しのときは、直前（LEAD_MS だけ前）に新しい host が届いている。
        // つなぎ直しのときは、切れている間の host を見逃しているかもしれないので、古いものは信じない
        // （古い busy を信じると、「次へ」が押せないまま止まる）
        if (performance.now() - this.hostAt > 1500 || this.host?.phase !== m.totals.phase) this.host = null
        this.ready = true
        this.hash = m.deckHash
        this.players = m.live?.count ?? m.size
        this.event = null
        this.notice('')
        void this.loadResults()
        break
      case 'host': {
        const before = this.host
        this.host = m
        this.hostAt = performance.now()
        this.lastStep = m.step
        this.ready = true
        this.awaiting = false
        this.players = m.players
        this.hash = m.deckHash
        // 終わったら、ビンゴした人の一覧を取り直す
        if (m.phase !== before?.phase && m.phase === 'done') void this.loadResults()
        break
      }
      case 'joined':
        this.players = m.count
        break
      case 'finalBall':
        this.notice('')
        this.event = () => `この 1 球で、景品がなくなります（残り ${n(m.prizesLeft)} 個）`
        break
      case 'drawScheduled':
        this.notice('')
        this.event = () => `抽選中（${n(m.drawNo)} 回目）— まもなく番号が出ます`
        break
      case 'numberRevealed':
        this.event = () => `${m.label} が出ました（${m.newBingo ? `ビンゴ ${n(m.newBingo)} 人` : '結果を表示中'}）`
        break
      case 'idle':
        this.event = () =>
          this.host?.auto
            ? `抽選 ${n(m.totals.drawCount)} 回目まで終了 — 自動で次の抽選に進みます`
            : `待機中 — 抽選 ${n(m.totals.drawCount)} 回目まで終了。「次へ」で次の抽選`
        void this.loadResults()
        break
      case 'bulkDrawn':
        this.event = () => `待機中 — 抽選 ${n(m.totals.drawCount)} 回目まで進めました。「次へ」で次の抽選`
        break
      case 'gameOver':
        this.event = null // フェーズ（done）の言葉を出す
        void this.loadResults()
        break
      case 'notice':
        this.notice(m.text)
        return
    }
    this.render()
  }

  private notice(text: string): void {
    const el = this.$('.lh-notice')
    el.textContent = text
    el.hidden = !text
  }

  // ---- 表示 -----------------------------------------------------------------

  // host がまだ届いていないとき（つないだ直後）は、フェーズから決める。
  // 押しても効かない場面で押せてしまうことはあるが、サーバーが受け流すので害はない
  private flow(): { phase: Phase; busy: boolean; auto: boolean } {
    return this.host ?? { phase: this.phase, busy: false, auto: false }
  }

  private phaseStatus(f: { phase: Phase; busy: boolean }): string {
    switch (f.phase) {
      case 'reception':
        return this.players === 0 ? '受付中 — まだだれも参加していません' : '受付中 — 参加がそろったら「受付を締め切って開始」'
      case 'playing':
        return f.busy ? 'ゲーム中 — 大画面の動きが終わるまで、少し待ってください' : `待機中 — 抽選 ${fmt(this.totals?.drawCount ?? 0)} 回目まで終了。「次へ」で次の抽選`
      case 'done':
        return 'おつかれさまでした。景品を渡すときは、「ビンゴした人」の一覧を見てください'
    }
  }

  private render(): void {
    const f = this.flow()
    const live = this.linkState.status === 'live'

    // 接続の状態
    const link = this.$('.lh-link')
    link.dataset.s = this.linkState.status
    link.textContent = live ? 'つながっています' : this.linkState.status === 'retrying' ? 'つなぎ直しています…' : 'つないでいます…'

    // いまの状況の 1 行
    // 終わったら、終わりの言葉にする（進行の状態は、大画面への知らせより 0.7 秒ほど先に届く。その間に、前の「抽選中」などを出さない）
    let status = this.event && f.phase !== 'done' ? this.event() : this.phaseStatus(f)
    // 切れている間はボタンを押せない。なぜ押せないのかを、いちばん読む場所に出す
    if (!this.ready) status = 'つないでいます…'
    else if (!live) status = 'つなぎ直しています… つながるまで、少し待ってください'
    this.$('.lh-status').textContent = status

    // 主ボタン。受付中は「受付を締め切って開始」、ゲーム中は「次へ」
    const label = f.phase === 'reception' ? '受付を締め切って開始 ▶' : '次へ ▶'
    const now = performance.now()
    if (label !== this.lastLabel) {
      // 名前が変わった瞬間に押すと、前のつもりで次の操作をしてしまう。ひと呼吸だけ押せなくする
      if (this.lastLabel) {
        this.guardUntil = now + 500
        this.later(520, () => this.render())
      }
      this.lastLabel = label
    }
    const next = this.$<HTMLButtonElement>('.lh-next')
    next.textContent = label
    const cannot = f.busy || f.phase === 'done' || (f.phase === 'reception' && this.players === 0)
    // 切れている間に押した分は、つながったときにまとめて届いてしまう。つながっている間だけ押せるようにする
    next.disabled = !this.ready || !live || this.awaiting || now < this.guardUntil || cannot

    const auto = this.$<HTMLInputElement>('.lh-auto input')
    auto.checked = f.auto
    auto.disabled = !this.ready || !live || f.phase === 'done'

    // 数字
    const t = this.totals
    const set = (k: string, text: string) => (this.$(`[data-k="${k}"]`).textContent = text)
    set('players', fmt(this.players))
    set('bots', this.host?.bots ? `うち仮想 ${fmt(this.host.bots)} 人` : '')
    set('connected', this.host ? fmt(this.host.connected) : '–')
    set('draws', fmt(t?.drawCount ?? this.host?.drawCount ?? 0))
    set('left', t ? fmt(t.prizesLeft) : '–')
    set('leftOf', t ? `/ ${fmt(t.prizes)} 個` : '個')
    set('reach', fmt(t?.reachHolders ?? 0))
    set('winners', fmt(t?.winners ?? 0))

    // 最後の番号で、景品の数より多い人がそろった（同じ番号の人は全員ビンゴにする）。だれに渡すかは、会場で決めてもらう
    const over = this.$('.lh-over')
    over.hidden = !t || t.winners <= t.prizes
    over.textContent =
      t && t.winners > t.prizes
        ? `最後の番号で、景品より多い人がそろいました（ビンゴ ${fmt(t.winners)} 人・景品 ${fmt(t.prizes)} 個）。だれが受け取るかは、会場で決めてください`
        : ''

    // リハーサル
    const canBots = this.ready && live && f.phase === 'reception'
    this.el.querySelectorAll<HTMLButtonElement>('[data-bots]').forEach((b) => (b.disabled = !canBots))
    this.$<HTMLButtonElement>('.lh-reset').disabled = !this.ready || !live

    this.$('.lh-hash').textContent = this.hash ? `抽選順のハッシュ ${this.hash}` : ''
  }

  // ログインの期限。ふだんは控えめに出し、残り 2 時間を切ったら目立たせて、その場でログインし直せるようにする。
  // 期限が過ぎても、つながっている間は進行を続けられる（ビンゴした人の一覧を取るときだけ、ログインし直しが要る）
  private renderExpiry(): void {
    if (this.dead) return
    const left = this.expiresAt - Date.now()
    const box = this.$('.lh-expiry')
    this.$('[data-k="expiry"]').textContent = left > 0 ? `ログインは ${clockText(this.expiresAt)} まで` : 'ログインの期限が切れました'
    box.classList.toggle('soon', left < 2 * 3600_000)
    this.$<HTMLButtonElement>('.lh-expiry .lh-relogin').hidden = left >= 2 * 3600_000
  }

  // ---- 確かめの窓 -----------------------------------------------------------

  // onOk が Promise を返したときは、終わるまで待って、true なら閉じる（ログインし直す窓。まちがえたら、窓を出したまま知らせる）
  private confirm(o: {
    title: string
    body: string
    ok: string
    danger?: boolean // 実行のボタンを赤い枠にする（取り返しのつかない操作）。ふだんは true
    onOk: (body: HTMLElement) => void | Promise<boolean>
    setup?: (body: HTMLElement) => void
  }): void {
    const modal = this.$('.lh-modal')
    const body = this.$('.lh-dialog-body')
    const ok = this.$<HTMLButtonElement>('.lh-ok')
    const cancel = this.$<HTMLButtonElement>('.lh-cancel')
    this.$('#lh-dialog-title').textContent = o.title
    body.innerHTML = o.body
    ok.textContent = o.ok
    ok.disabled = false
    ok.classList.toggle('lh-danger', o.danger !== false)
    modal.hidden = false
    // はじめは「やめる」にフォーカスを置く（Enter や Space を押しただけでは、実行にならないように）。
    // 入れる欄がある窓は、setup で欄にフォーカスを移す
    cancel.focus()
    o.setup?.(body)
    const close = () => {
      modal.hidden = true
      this.modalClose = null
      ok.onclick = cancel.onclick = modal.onclick = null
    }
    this.modalClose = close
    cancel.onclick = close
    modal.onclick = (e) => {
      if (e.target === modal) close()
    }
    ok.onclick = () => {
      if (ok.disabled) return
      const done = o.onOk(body)
      if (!(done instanceof Promise)) return close()
      ok.disabled = true
      void done.then((shut) => {
        if (this.modalClose !== close) return // 待っている間に閉じられた
        ok.disabled = false
        if (shut) close()
      })
    }
  }

  // コンソールを開いたまま、ログインし直す（会の途中で、ログインの画面に戻さない）
  private relogin(): void {
    this.confirm({
      title: 'ログインし直す',
      body: `<form class="lh-relogin-form" novalidate>${loginFieldsHtml(this.totp)}</form>`,
      ok: 'ログイン',
      danger: false,
      setup: (body) => {
        const form = q<HTMLFormElement>(body, 'form')
        // 欄の中で Enter を押したら、ログインのボタンと同じ
        form.addEventListener('submit', (e) => {
          e.preventDefault()
          this.$<HTMLButtonElement>('.lh-ok').click()
        })
        q<HTMLInputElement>(form, '[name="hostKey"]').focus()
      },
      onOk: async (body) => {
        const error = q(body, '.lh-error')
        const fail = (text: string) => {
          error.textContent = text
          error.hidden = !text
          return false
        }
        const req = readLogin(body, this.totp)
        if (typeof req === 'string') return fail(req)
        fail('')
        try {
          const res = await this.api.login(this.code, req)
          if (this.dead) return true
          this.token = res.token
          this.expiresAt = res.expiresAt
          this.authLost = false
          this.onLogin(res)
          this.renderExpiry()
          void this.loadResults()
          return true
        } catch (e) {
          return fail(say(e))
        }
      },
    })
  }

  private askReset(): void {
    const now = this.host?.settings // いまの景品の数（サーバーから届いている）
    const t = this.totals
    const bots = this.host?.bots ?? 0
    // ビンゴした人がいるなら、消える前に一覧を保存できるようにする（一覧は、いまの分を取り直しておく）
    const winners = this.rows.length > 0 || (t?.winners ?? 0) > 0
    if (winners) void this.loadResults()
    this.confirm({
      title: '最初からやり直しますか？',
      body: `
        <p>番号もビンゴした人も、ぜんぶ消えます。参加している人はそのまま残って、カードは配り直しになります。</p>
        ${
          winners
            ? `<div class="lh-warn lh-reset-csv">
          <p>ビンゴした人の一覧は消えます。残すなら、先に保存してください</p>
          <button type="button" class="lh-btn lh-csv"${this.rows.length ? '' : ' disabled'}>CSV で保存</button>
        </div>`
            : ''
        }
        ${bots ? `<p>仮想の参加者 ${fmt(bots)} 人も、そのまま残ります。</p>` : ''}
        <label class="lh-check lh-change"><input type="checkbox" /> 景品の数も変える</label>
        <div class="lh-counts" hidden>${prizesHtml(now?.prizes ?? t?.prizes ?? PRIZES_INIT)}</div>`,
      ok: 'ぜんぶ消して、最初からやり直す',
      setup: (body) => {
        const change = q<HTMLInputElement>(body, '.lh-change input')
        const counts = q(body, '.lh-counts')
        bindPrizes(counts)
        change.addEventListener('change', () => (counts.hidden = !change.checked))
        body.querySelector('.lh-csv')?.addEventListener('click', () => this.saveCsv())
      },
      onOk: (body) => {
        // 設定を付けなければ、サーバーがいまの景品の数のままやり直す
        if (!q<HTMLInputElement>(body, '.lh-change input').checked) this.link.send({ type: 'reset' })
        else this.link.send({ type: 'reset', settings: { prizes: readPrizes(body) } })
      },
    })
  }

  // ---- ビンゴした人の一覧 ---------------------------------------------------

  private async loadResults(): Promise<void> {
    // 取っている最中にまた頼まれたら、終わってからもう 1 回だけ取る
    if (this.loading) {
      this.again = true
      return
    }
    this.loading = true
    const reload = this.$<HTMLButtonElement>('.lh-reload')
    reload.disabled = true
    try {
      const rows = await this.api.results(this.code, this.token)
      if (this.dead) return
      this.rows = rows
      this.authLost = false
      this.renderResults('')
    } catch (e) {
      if (this.dead) return
      // ログインの期限が切れていた。会の途中なので、ログインの画面には戻さない（進行は、つながっている間は続けられる）。
      // 一覧の欄で知らせて、その場でログインし直せるようにする。前に取れた一覧は、そのまま見せておく
      if (e instanceof ApiError && (e.status === 401 || e.status === 403)) {
        this.authLost = true
        this.renderResults('')
        this.renderExpiry()
        return
      }
      this.renderResults('一覧を取れませんでした。「更新」を押してください')
    } finally {
      this.loading = false
      reload.disabled = false
    }
    if (this.again && !this.dead) {
      this.again = false
      void this.loadResults()
    }
  }

  private renderResults(error: string): void {
    const rows = this.rows
    const bots = rows.filter((r) => r.bot).length
    this.$('[data-k="resultCount"]').textContent = rows.length ? `${fmt(rows.length)} 人${bots ? `（うち仮想 ${fmt(bots)} 人）` : ''}` : ''
    const msg = this.$('.lh-results-msg')
    msg.textContent = error || 'まだビンゴした人はいません'
    msg.hidden = this.authLost || (!error && rows.length > 0)
    this.$('.lh-results-auth').hidden = !this.authLost
    this.$('.lh-table').hidden = rows.length === 0
    // 一覧の欄と、やり直しの窓の「CSV で保存」
    this.el.querySelectorAll<HTMLButtonElement>('.lh-csv').forEach((b) => (b.disabled = rows.length === 0))
    this.$('.lh-table tbody').innerHTML = rows
      .map(
        (r) =>
          `<tr${r.bot ? ' class="bot"' : ''}><td>${fmt(r.rank)}</td><td>${esc(r.name)}${r.bot ? '<i>仮想</i>' : ''}</td><td>${cardNoText(r.cardNo)}</td><td>${fmt(r.drawNo)} 回目 ${esc(r.label)}</td></tr>`,
      )
      .join('')
  }

  private saveCsv(): void {
    if (!this.rows.length) return
    // 名前は参加者が自由に入れた文字。表計算ソフトが式として読まないように、記号で始まるものには ' を付ける
    const cell = (s: string) => `"${(/^[=+\-@\t\r]/.test(s) ? `'${s}` : s).replace(/"/g, '""')}"`
    const lines = [
      ['順番', '名前', 'カードの No.', '何回目', '番号', '仮想'],
      ...this.rows.map((r) => [String(r.rank), r.name, cardNoText(r.cardNo), String(r.drawNo), r.label, r.bot ? '仮想' : '']),
    ]
    // 先頭の BOM は、Excel で文字化けしないため
    const blob = new Blob(['﻿' + lines.map((l) => l.map(cell).join(',')).join('\r\n') + '\r\n'], { type: 'text/csv;charset=utf-8' })
    const a = h('a')
    a.href = URL.createObjectURL(blob)
    a.download = `bingoo-${this.code}-ビンゴした人.csv`
    document.body.append(a)
    a.click()
    a.remove()
    this.later(1000, () => URL.revokeObjectURL(a.href))
  }
}
