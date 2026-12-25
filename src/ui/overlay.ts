import { BILLING_CONFIG } from '../billing-config';
import { PLAYERS, RACKETS, SURFACES, isWinterEventWindow } from '../data';
import { generateRoomCode } from '../engine/multiplayer';
import type { MatchEngine } from '../engine/match';
import type { RenderedPoster } from '../engine/monetization';
import {
  PAY_MESSAGES,
  PayClient,
  formatPayPrice,
  formatPayQuota,
  isTemporaryPayError,
} from '../engine/pay-client';
import type { PanelId } from '../types';

const TENNIS_BALL_SVG = `<svg class="brand-ball" viewBox="0 0 64 64" fill="none">
  <circle cx="32" cy="32" r="28" fill="#c8ff2e"/>
  <path d="M12 20 C25 25 25 39 12 44 M52 20 C39 25 39 39 52 44" stroke="#0d1c19" stroke-width="4.5" stroke-linecap="round"/>
</svg>`;

const RACKET_ICON_SVG = (color: string) => `<svg width="34" height="34" viewBox="0 0 40 40" fill="none">
  <ellipse cx="23" cy="15" rx="10" ry="12" transform="rotate(32 23 15)" stroke="${color}" stroke-width="3"/>
  <path d="M18 11 L28 19 M21 8 L29 15 M15 15 L25 22 M19 20 L27 10" stroke="rgba(255,255,255,0.5)" stroke-width="1"/>
  <line x1="15" y1="25" x2="7" y2="35" stroke="#e4eef2" stroke-width="3.4" stroke-linecap="round"/>
</svg>`;

interface ShareFeedbackState {
  grantedMatches: number;
  unlockedRackets: boolean;
  message: string;
  inviteUrl: string;
  copyText: string;
  copiedOk: boolean;
}

interface PosterModalState {
  poster: RenderedPoster;
  objectUrl: string | null;
  rewardText: string;
  returnToPanel: PanelId;
}

interface CheckoutUiState {
  epoch: number;
  orderId: string;
  reference: string;
  busy: boolean;
  phase:
    | 'loading'
    | 'insufficient'
    | 'waiting'
    | 'ready'
    | 'pending'
    | 'unlocked'
    | 'error'
    | 'static'
    | 'redirect';
  statusText: string;
  statusTone: 'normal' | 'ok' | 'warn';
  payUrl: string;
  expires: number | null;
  priceFen: number;
  unit: 'COUNT' | 'POINT';
  units: number;
  retryOp: 'prepare' | 'start' | 'check' | 'unlock' | null;
  showCheckBtn: boolean;
  canonicalUrl: string;
  pollRounds: number;
}

export class UIOverlay {
  private root: HTMLElement;
  private toastEl: HTMLElement;
  private toastTimer: number | null = null;
  private engine: MatchEngine;
  public readonly payClient: PayClient;
  public activePanel: PanelId = '';
  private joinDigits = '';
  private shareFeedback: ShareFeedbackState | null = null;
  private posterState: PosterModalState | null = null;
  private checkoutState: CheckoutUiState | null = null;
  private payPollTimer: number | null = null;
  private payExpiryTimer: number | null = null;

  constructor(root: HTMLElement, toastEl: HTMLElement, engine: MatchEngine, payClient: PayClient) {
    this.root = root;
    this.toastEl = toastEl;
    this.engine = engine;
    this.payClient = payClient;

    // Auto-recheck payment status when returning from Alipay app / tab
    const onReturnFocus = () => {
      if (
        !document.hidden &&
        this.activePanel === 'checkout' &&
        this.checkoutState &&
        !this.checkoutState.busy &&
        this.checkoutState.showCheckBtn
      ) {
        this.submitCheckout('check');
      }
    };
    window.addEventListener('pageshow', onReturnFocus);
    document.addEventListener('visibilitychange', onReturnFocus);
  }

  public showToast(msg: string): void {
    this.toastEl.textContent = msg;
    this.toastEl.classList.add('visible');
    if (this.toastTimer) clearTimeout(this.toastTimer);
    this.toastTimer = window.setTimeout(() => {
      this.toastEl.classList.remove('visible');
    }, 3600);
  }

  public openPanel(panel: PanelId): void {
    if (this.activePanel === 'checkout' && panel !== 'checkout') {
      this.stopCheckoutTimers();
    }
    if (this.activePanel === 'poster' && panel !== 'poster') {
      this.revokePosterObjectUrl();
    }
    this.activePanel = panel;
    if (panel === 'join') this.joinDigits = '';
    if (panel === 'pass') this.shareFeedback = null;
    this.render();
  }

  public closePanel(): void {
    if (this.activePanel === 'pause') {
      this.engine.setPaused(false);
    }
    if (this.activePanel === 'wait') {
      this.engine.closeDuel();
    }
    if (this.activePanel === 'checkout') {
      this.stopCheckoutTimers();
      if (this.checkoutState) this.checkoutState.epoch++;
    }
    if (this.activePanel === 'poster') {
      const back = this.posterState?.returnToPanel || '';
      this.revokePosterObjectUrl();
      this.posterState = null;
      this.activePanel = back;
      this.render();
      return;
    }
    this.activePanel = '';
    this.render();
  }

  /** Open the single-tier ¥1.90 Alipay / OPCPay checkout modal and start server verification */
  public openCheckout(overrideOrderId?: string | null, forceCheck = false): void {
    const m = this.engine.monetization;
    if (m.wallet.isPro) {
      this.showToast('你已是 DEUCE CLUB 永久 Pro 会员，无需重复购买！');
      this.openPanel('pass');
      return;
    }

    this.stopCheckoutTimers();
    const orderId = m.getOrCreatePendingOrderId(overrideOrderId);
    const prevEpoch = this.checkoutState?.epoch ?? 0;
    const policy = this.payClient.policy;

    this.checkoutState = {
      epoch: prevEpoch + 1,
      orderId,
      reference: m.wallet.pendingReference || '',
      busy: false,
      phase: 'loading',
      statusText: '正在连接一人付核对 ¥1.90 套餐与可用额度…',
      statusTone: 'normal',
      payUrl: '',
      expires: null,
      priceFen: policy.priceFen || 190,
      unit: policy.unit || 'COUNT',
      units: policy.units || 1,
      retryOp: null,
      showCheckBtn: false,
      canonicalUrl: policy.canonical || '',
      pollRounds: 0,
    };

    this.activePanel = 'checkout';
    this.render();
    this.bootCheckout(forceCheck);
  }

  private async bootCheckout(forceCheck: boolean): Promise<void> {
    const st = this.checkoutState;
    if (!st) return;
    const tag = st.epoch;

    const policy = await this.payClient.fetchConfig();
    if (!this.checkoutState || this.checkoutState.epoch !== tag) return;

    this.checkoutState.priceFen = policy.priceFen;
    this.checkoutState.unit = policy.unit;
    this.checkoutState.units = policy.units;

    if (policy.mode === 'redirect' && policy.canonical) {
      this.checkoutState.phase = 'redirect';
      this.checkoutState.canonicalUrl = policy.canonical;
      this.checkoutState.statusTone = 'normal';
      this.checkoutState.statusText = '支付宝收款仅在正式 HTTPS 主站开启，点击下方前往主站完成 ¥1.90 购买与自动解锁。';
      this.render();
      return;
    }

    if (policy.mode === 'free') {
      this.checkoutState.phase = 'static';
      this.checkoutState.statusTone = 'ok';
      this.checkoutState.statusText =
        '当前站点处于免费预览模式（OPCPAY_MODE 未切为 live），无需付费，可直接通过上方分享免费领局数或使用体验码 XMAS2026。';
      this.render();
      return;
    }

    if (policy.mode === 'static') {
      this.checkoutState.phase = 'static';
      this.checkoutState.statusTone = 'warn';
      this.checkoutState.statusText =
        '当前页面托管在纯静态站点，尚未连接到 Cloudflare Worker 支付后端。部署 Worker 并配置 opcpay_api_key + OPCPAY_MODE=live 后即可在此弹窗直接拉起 ¥1.90 支付宝扫码与自动解锁。';
      this.render();
      return;
    }

    const op = forceCheck || this.checkoutState.reference ? 'check' : 'prepare';
    await this.submitCheckout(op);
  }

  private async submitCheckout(op: 'prepare' | 'start' | 'check' | 'unlock'): Promise<void> {
    const st = this.checkoutState;
    if (!st || st.busy || this.activePanel !== 'checkout') return;
    const tag = st.epoch;
    st.busy = true;
    this.stopCheckoutTimers();
    st.statusTone = 'normal';
    st.statusText =
      op === 'prepare'
        ? '正在查询本机可用额度…'
        : op === 'start'
          ? '正在向支付宝生成 ¥1.90 付款入口…'
          : op === 'unlock'
            ? '正在确认核销并永久解锁 Pro…'
            : '正在核对支付宝付款与解锁状态…';
    this.render();

    try {
      if (op === 'prepare' || op === 'check') {
        const sess = await this.payClient.ensureGuestSession();
        if (!this.checkoutState || this.checkoutState.epoch !== tag) return;
        if (sess.isPro) {
          this.finishServerUnlock(sess.reference || st.reference);
          return;
        }
      }

      let result;
      try {
        result = await this.payClient.request(op, st.orderId);
      } catch (err) {
        if (op !== 'prepare' || !isTemporaryPayError(err)) throw err;
        if (!this.checkoutState || this.checkoutState.epoch !== tag) return;
        st.statusText = '查询可用额度时连接中断，正在自动重试…';
        this.render();
        await new Promise((r) => setTimeout(r, 650));
        if (!this.checkoutState || this.checkoutState.epoch !== tag) return;
        result = await this.payClient.request('prepare', st.orderId);
      }

      if (!this.checkoutState || this.checkoutState.epoch !== tag) return;

      if (result.reference) {
        st.reference = result.reference;
        this.engine.monetization.setPendingReference(result.reference);
      }

      if (result.state === 'unlocked') {
        this.finishServerUnlock(result.reference || st.reference);
        return;
      }

      if (result.state === 'ready') {
        st.payUrl = '';
        st.expires = null;
        st.phase = 'ready';
        st.showCheckBtn = false;
        st.retryOp = null;
        if (result.priceFen) st.priceFen = result.priceFen;
        if (result.unit) st.unit = result.unit;
        if (result.units) st.units = result.units;
        st.statusTone = 'ok';
        st.statusText = `付款已到账！点击下方按钮确认扣除 ${formatPayQuota(st.unit, st.units)}，立即永久解锁 DEUCE CLUB Pro。`;
      } else if (result.state === 'pending') {
        st.payUrl = '';
        st.phase = 'pending';
        st.showCheckBtn = true;
        st.retryOp = 'unlock';
        st.statusTone = 'normal';
        st.statusText = PAY_MESSAGES.pending;
      } else if (result.state === 'insufficient') {
        st.payUrl = '';
        st.phase = 'insufficient';
        st.showCheckBtn = false;
        st.retryOp = null;
        st.statusTone = 'normal';
        st.statusText = `使用支付宝购买 ${formatPayQuota(st.unit, st.units)}（${formatPayPrice(st.priceFen)}），付款后回到本浏览器立即永久解锁。`;
      } else if (result.state === 'waiting') {
        st.phase = 'waiting';
        st.showCheckBtn = true;
        st.retryOp = null;
        st.statusTone = 'normal';
        if (result.url) {
          st.payUrl = result.url;
          st.expires = result.expires ?? null;
          if (st.expires) {
            const leftMs = Math.max(0, Math.min(st.expires - Date.now(), 2147483647));
            this.payExpiryTimer = window.setTimeout(() => {
              if (this.checkoutState && this.checkoutState.epoch === tag) {
                this.checkoutState.payUrl = '';
                this.checkoutState.statusTone = 'warn';
                this.checkoutState.statusText = PAY_MESSAGES.expired;
                this.render();
              }
            }, leftMs);
          }
        }
        st.statusText = '请用手机支付宝扫码或点击下方按钮打开支付宝完成付款，付款后本页将自动核验解锁。已付款请勿重复支付。';
        if (st.pollRounds < 18) {
          st.pollRounds++;
          this.payPollTimer = window.setTimeout(() => {
            if (
              this.activePanel === 'checkout' &&
              this.checkoutState?.epoch === tag &&
              !document.hidden &&
              !this.checkoutState.busy
            ) {
              this.submitCheckout('check');
            }
          }, 8000);
        }
      } else {
        throw new Error('pending');
      }
    } catch (err) {
      if (!this.checkoutState || this.checkoutState.epoch !== tag) return;
      const code = err instanceof Error ? err.message : 'unavailable';
      st.phase = 'error';
      st.statusTone = 'warn';
      if (['plan', 'link', 'expired', 'review', 'owner', 'session', 'access'].includes(code)) {
        st.payUrl = '';
      }
      if (code === 'missing') {
        st.statusText = '未查到该订单的解锁记录。若已付款请保留下方订单编号，切勿重复购买。';
        st.retryOp = null;
        st.showCheckBtn = false;
      } else if (code === 'session') {
        st.statusText = PAY_MESSAGES.session;
        st.retryOp = st.reference ? null : 'prepare';
        st.showCheckBtn = false;
      } else {
        st.statusText =
          op === 'prepare' && (isTemporaryPayError(err) || !PAY_MESSAGES[code])
            ? '暂时无法查询可用次数，请稍后重试。'
            : PAY_MESSAGES[code] || PAY_MESSAGES.unavailable;
        st.retryOp = ['owner', 'review', 'expired'].includes(code) ? null : op;
        st.showCheckBtn = Boolean(st.reference) && !['owner', 'review', 'missing', 'session'].includes(code);
      }
    } finally {
      if (this.checkoutState && this.checkoutState.epoch === tag) {
        this.checkoutState.busy = false;
        this.render();
      }
    }
  }

  private finishServerUnlock(reference: string): void {
    this.stopCheckoutTimers();
    this.engine.monetization.applyServerProGrant(reference);
    if (this.checkoutState) {
      this.checkoutState.busy = false;
      this.checkoutState.payUrl = '';
      this.checkoutState.phase = 'unlocked';
      this.checkoutState.reference = reference;
      this.checkoutState.showCheckBtn = false;
      this.checkoutState.statusTone = 'ok';
      this.checkoutState.statusText =
        '已永久解锁 DEUCE CLUB Pro！无限单机局数、全套高阶球拍及专属金标已立即生效。';
    }
    this.showToast('🎉 支付宝付款已确认，DEUCE CLUB 永久 Pro 已解锁！');
    this.render();
  }

  private stopCheckoutTimers(): void {
    if (this.payPollTimer) {
      clearTimeout(this.payPollTimer);
      this.payPollTimer = null;
    }
    if (this.payExpiryTimer) {
      clearTimeout(this.payExpiryTimer);
      this.payExpiryTimer = null;
    }
  }

  private revokePosterObjectUrl(): void {
    if (this.posterState?.objectUrl) {
      URL.revokeObjectURL(this.posterState.objectUrl);
      this.posterState.objectUrl = null;
    }
  }

  public render(): void {
    const s = this.engine.state;
    const m = this.engine.monetization;
    const hero = PLAYERS[s.heroId] ?? PLAYERS[5];
    const activeOppId = s.holiday ? s.winterCpuId : s.cpuId;
    const opp = PLAYERS[activeOppId] ?? PLAYERS[0];
    const racket = RACKETS[s.racketId] ?? RACKETS[0];
    const surface = SURFACES[s.surfaceId] ?? SURFACES[3];
    const leftMatches = m.getTotalMatchesLeft();
    const energyPillHtml = m.wallet.isPro
      ? `<button class="energy-pill pro" data-act="open:pass" aria-label="CLUB PRO 会员">★ CLUB PRO · 无限</button>`
      : `<button class="energy-pill ${leftMatches <= 0 ? 'empty' : ''}" data-act="open:pass" aria-label="剩余局数与福利">
          <span>⚡ ${leftMatches} 局</span>
          <span class="energy-pill-plus">+</span>
        </button>`;

    let html = '';

    if (s.scene === 'menu') {
      html += `
      <div class="menu-screen">
        <img class="menu-cover-bg" src="./assets/cover.jpg" alt="" />
        <div class="menu-cover-scrim"></div>
        <div class="menu-topbar">
          <div class="brand-mark">
            ${TENNIS_BALL_SVG}
            <span class="brand-name">TENNIS CLUB</span>
          </div>
          <div class="top-actions">
            ${energyPillHtml}
            <button class="icon-btn" data-act="open:stats" aria-label="个人战绩" title="个人战绩">
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                <path d="M6 9H4a2 2 0 0 1-2-2V5h4m12 4h2a2 2 0 0 0 2-2V5h-4M6 4h12v7a6 6 0 0 1-12 0V4Zm6 13v4m-4 0h8"/>
              </svg>
            </button>
            <button class="icon-btn" data-act="open:guide" aria-label="玩法指南" title="玩法指南">
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                <circle cx="12" cy="12" r="9"/><path d="M9.5 9.5a2.5 2.5 0 1 1 3.7 2.2c-.8.4-1.2 1-1.2 1.8v.5m0 3h.01"/>
              </svg>
            </button>
            <button class="icon-btn" data-act="open:sound" aria-label="声音设置" title="声音设置">
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                <path d="M11 5 6 9H3v6h3l5 4V5Z"/>
                ${
                  this.engine.audio.sfxEnabled || this.engine.audio.musicEnabled
                    ? '<path d="M15.5 8.5a5 5 0 0 1 0 7M18.5 5.5a9 9 0 0 1 0 13"/>'
                    : '<path d="m16 9 6 6m0-6-6 6"/>'
                }
              </svg>
            </button>
          </div>
        </div>

        <div class="hero-block">
          <div class="hero-kicker">
            <span class="hero-bars"><span></span><span></span><span></span></span>
            <span>${s.holiday ? '决胜两分 · 圣诞雪夜限定' : '决胜两分'}</span>
          </div>
          <h1 class="hero-title">DEUCE</h1>

          <div class="cta-row">
            <button class="btn-primary" data-act="start:solo">
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.3">
                <circle cx="10" cy="10" r="6"/><path d="m14.5 14.5 5 5"/>
              </svg>
              ${s.holiday ? '开始雪夜单机' : '单机比赛'}
            </button>
            <button class="btn-secondary" data-act="open:duel">
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                <path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/>
                <path d="M22 21v-2a4 4 0 0 0-3-3.87M16 3.13a4 4 0 0 1 0 7.75"/>
              </svg>
              好友对战
            </button>
          </div>

          <button class="winter-banner" data-act="open:winter">
            <span class="winter-banner-left">
              <span>❄</span>
              <span>圣诞雪夜赛 · 滨江灯光球场</span>
            </span>
            <span class="winter-banner-right">限时特邀 12.15 – 01.06 ›</span>
          </button>
        </div>

        <div class="loadout-dock">
          <button class="dock-item" data-act="open:hero">
            <img class="dock-avatar" src="./assets/p${hero.id}.jpg" alt="${hero.name}" />
            <div class="dock-meta">
              <div class="dock-label">球员</div>
              <div class="dock-value">${hero.name}</div>
            </div>
          </button>

          <button class="dock-item" data-act="open:cpu">
            ${
              opp.winterGuest
                ? `<div class="dock-avatar" style="background:linear-gradient(135deg,#c91e36,#7a1026);display:grid;place-items:center;font-size:21px;border-color:#ffd778;">❄</div>`
                : `<img class="dock-avatar" src="./assets/p${opp.id}.jpg" alt="${opp.name}" />`
            }
            <div class="dock-meta">
              <div class="dock-label">对手</div>
              <div class="dock-value">${opp.name}</div>
            </div>
          </button>

          <button class="dock-item" data-act="open:racket">
            <div class="dock-thumb" style="background: radial-gradient(circle at 60% 40%, ${racket.colorHex}33, #0b1918);">
              ${RACKET_ICON_SVG(racket.colorHex)}
            </div>
            <div class="dock-meta">
              <div class="dock-label">球拍</div>
              <div class="dock-value">${racket.name}</div>
            </div>
          </button>

          <button class="dock-item" data-act="open:surface">
            <div class="dock-thumb" style="background: ${
              s.holiday
                ? 'linear-gradient(135deg, #273475, #8e1d3b)'
                : `linear-gradient(135deg, ${surface.courtBands[0]}, ${surface.courtBands[1]})`
            };">
              <span style="font-size:11px;font-weight:800;letter-spacing:.08em;color:#fff;">${
                s.holiday ? '❄ 雪夜' : surface.name
              }</span>
            </div>
            <div class="dock-meta">
              <div class="dock-label">场地</div>
              <div class="dock-value">${s.holiday ? `${surface.venueName} · 雪夜` : surface.venueName}</div>
            </div>
          </button>
        </div>
      </div>`;
    }

    if (s.scene === 'game') {
      html += `
      <div class="game-controls">
        <button class="icon-btn" data-act="open:sound" aria-label="声音设置" title="声音设置">
          <svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
            <path d="M11 5 6 9H3v6h3l5 4V5Z"/>
            ${
              this.engine.audio.sfxEnabled || this.engine.audio.musicEnabled
                ? '<path d="M15.5 8.5a5 5 0 0 1 0 7"/>'
                : '<path d="m16 9 6 6m0-6-6 6"/>'
            }
          </svg>
        </button>
        <button class="icon-btn" data-act="pause" aria-label="暂停" title="暂停 / 菜单">
          <svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2">
            <rect x="6" y="4" width="4" height="16" rx="1"/><rect x="14" y="4" width="4" height="16" rx="1"/>
          </svg>
        </button>
      </div>`;
    }

    if (this.activePanel) {
      html += this.renderModal(this.activePanel);
    } else if (s.scene === 'result') {
      html += this.renderResultModal();
    }

    this.root.innerHTML = html;
    this.bindEvents();

    // Draw live Alipay QR code onto checkout canvas after DOM mounts
    if (this.activePanel === 'checkout' && this.checkoutState?.payUrl) {
      const qrCanvas = this.root.querySelector<HTMLCanvasElement>('#pay-qr-canvas');
      if (qrCanvas) {
        this.payClient.renderQrToCanvas(qrCanvas, this.checkoutState.payUrl);
      }
    }
  }

  private renderResultModal(): string {
    const s = this.engine.state;
    const win = s.advantage > 0;
    const rival = s.rival;
    const rivalLine = rival
      ? `<div class="modal-footnote" style="margin-bottom:14px;color:#c8ff2e;">
          PK 对照：好友最高球速 ${rival.topSpeed} km/h · 甜点 ${rival.perfects} 次 · 最长 ${rival.bestRally} 拍
        </div>`
      : '';

    return `
    <div class="modal-backdrop">
      <div class="modal-card">
        <div class="result-banner">
          <div class="result-tag ${win ? 'win' : 'lose'}">${win ? 'DEUCE VICTORY' : 'MATCH OVER'}</div>
          <div class="result-headline">${win ? '决胜拿下！' : '惜败一筹'}</div>
          <div class="modal-footnote" style="margin-top:6px;">
            ${s.holiday ? '圣诞雪夜赛 · ' : ''}${SURFACES[s.surfaceId].venueName} · 得分 ${s.pointsWon} - ${s.pointsPlayed - s.pointsWon}
          </div>
        </div>

        <div class="stat-grid">
          <div class="stat-tile">
            <div class="stat-val">${s.topSpeed || '--'} <span style="font-size:13px;font-weight:700;">km/h</span></div>
            <div class="stat-lbl">最高球速</div>
          </div>
          <div class="stat-tile">
            <div class="stat-val">${s.bestRally}</div>
            <div class="stat-lbl">最长回合</div>
          </div>
          <div class="stat-tile">
            <div class="stat-val">${s.perfectCount}</div>
            <div class="stat-lbl">甜点击球</div>
          </div>
          <div class="stat-tile">
            <div class="stat-val">${s.peakCombo}×</div>
            <div class="stat-lbl">最高连击</div>
          </div>
        </div>

        ${rivalLine}

        <div class="option-stack">
          ${
            s.duelMode
              ? `<button class="btn-primary" data-act="duel:rematch">${
                  this.engine.duelRematchLocal ? '等待对手确认再来一局…' : '再来一局'
                }</button>`
              : `<button class="btn-primary" data-act="start:again">再来一局${
                  this.engine.monetization.wallet.isPro
                    ? ''
                    : `（剩 ${this.engine.monetization.getTotalMatchesLeft()} 局）`
                }</button>
                 <button class="btn-secondary" data-act="share:poster">生成战绩分享海报${
                   this.engine.monetization.getShareQuotaLeftToday() > 0 && !this.engine.monetization.wallet.isPro
                     ? '（领 +3 局）'
                     : ''
                 }</button>
                 <button class="btn-secondary" data-act="share:pk">复制好友 PK 挑战链接</button>`
          }
          <button class="btn-secondary" data-act="go:menu">返回俱乐部首页</button>
        </div>
      </div>
    </div>`;
  }

  private renderModal(panel: PanelId): string {
    const s = this.engine.state;
    let title = '';
    let body = '';

    if (panel === 'hero' || panel === 'cpu') {
      const isHero = panel === 'hero';
      title = isHero ? '选择球员' : '选择对手';
      const current = isHero ? s.heroId : s.holiday ? s.winterCpuId : s.cpuId;
      const santaBanner =
        !isHero && isWinterEventWindow()
          ? `<button class="option-row ${current === 6 ? 'active' : ''}" style="margin-bottom:12px;" data-act="pick:cpu:6">
              <div class="swatch-box" style="background:linear-gradient(135deg,#c91e36,#7a1026);font-size:22px;">❄</div>
              <div class="option-main">
                <div class="option-name">雪夜老人 <span class="option-pill" style="background:rgba(200,255,46,0.2);color:var(--volt);">圣诞特邀</span></div>
                <div class="option-desc">圣诞限定传奇对手 · 经典单反 · 搭配雪夜灯光球场</div>
              </div>
            </button>`
          : '';
      const cards = PLAYERS.slice(0, 6)
        .map(
          (p) => `
        <button class="player-card ${p.id === current ? 'active' : ''}" data-act="pick:${panel}:${p.id}">
          <img src="./assets/p${p.id}.jpg" alt="${p.name}" />
          ${p.id === current ? '<span class="check-dot">✓</span>' : ''}
          <div class="player-card-name">${p.name}</div>
          <div class="player-card-sub">${p.title}</div>
        </button>`
        )
        .join('');
      body = `
        ${santaBanner}
        <div class="player-grid">${cards}</div>
        <div class="modal-footnote">正手与反手由站位自动决定 · 罗杰与雪夜老人支持单手反拍动作</div>`;
    } else if (panel === 'racket') {
      title = '选择球拍';
      const m = this.engine.monetization;
      body = `<div class="option-stack">${RACKETS.map((r) => {
        const unlocked = m.isRacketUnlocked(r.id);
        return `
        <button class="option-row ${r.id === s.racketId ? 'active' : ''}" data-act="${
          unlocked ? `pick:racket:${r.id}` : 'open:pass'
        }">
          <div class="swatch-box" style="background: radial-gradient(circle, ${r.colorHex}33, #0c1b1a);">
            ${RACKET_ICON_SVG(r.colorHex)}
          </div>
          <div class="option-main">
            <div class="option-name">${r.name} <span class="option-pill">${r.tagline}</span>${
              unlocked
                ? ''
                : `<span class="option-pill" style="background:rgba(255,215,102,0.18);color:#ffe082;">🔒 分享或 ¥1.90 解锁</span>`
            }</div>
            <div class="option-desc">${r.detail}</div>
          </div>
        </button>`;
      }).join('')}</div>`;
    } else if (panel === 'surface') {
      title = '选择球场';
      const winterRow = isWinterEventWindow()
        ? `<button class="option-row ${s.holiday ? 'active' : ''}" data-act="pick:surface:winter">
            <div class="swatch-box" style="background: linear-gradient(135deg, #273475, #8e1d3b);">
              <span style="font-size:12px;font-weight:800;">❄ 雪夜</span>
            </div>
            <div class="option-main">
              <div class="option-name">滨江老船厂 · 圣诞雪夜 <span class="option-pill" style="background:rgba(200,255,46,0.2);color:var(--volt);">圣诞默认</span></div>
              <div class="option-desc">漫天飘雪 · 滨江暖灯 · 圣诞限定硬地球场</div>
            </div>
          </button>`
        : '';
      body = `<div class="option-stack">${winterRow}${SURFACES.map(
        (sf) => `
        <button class="option-row ${!s.holiday && sf.id === s.surfaceId ? 'active' : ''}" data-act="pick:surface:${sf.id}">
          <div class="swatch-box" style="background: linear-gradient(135deg, ${sf.courtBands[0]}, ${sf.courtBands[1]});">
            <span style="font-size:12px;font-weight:800;">${sf.name}</span>
          </div>
          <div class="option-main">
            <div class="option-name">${sf.venueName} <span class="option-pill">${sf.tagline}</span></div>
            <div class="option-desc">弹跳高度 ×${sf.bounceHeight.toFixed(2)} · 落地节奏 ×${sf.bounceSpeed.toFixed(2)}</div>
          </div>
        </button>`
      ).join('')}</div>`;
    } else if (panel === 'winter') {
      title = '圣诞雪夜赛';
      const winterCast = [PLAYERS[6], ...PLAYERS.slice(0, 6)];
      body = `
        <div class="winter-hero">
          <img class="winter-hero-bg" src="./assets/skyline-harbor.jpg" alt="" />
          <div class="winter-hero-scrim"></div>
          <div style="font-size:12px;color:#ffdca8;font-weight:700;">WINTER NIGHT OPEN</div>
          <div style="font-size:20px;font-weight:900;">滨江老船厂 · 雪夜硬地</div>
        </div>
        <div style="font-size:13px;color:var(--text-muted);margin-bottom:10px;">
          选择雪夜对手 · <strong style="color:#fff;">${PLAYERS[s.winterCpuId].name}</strong>
        </div>
        <div class="winter-chips">
          ${winterCast
            .map(
              (p) => `
            <button class="winter-chip ${s.winterCpuId === p.id ? 'active' : ''}" data-act="pick:winterCpu:${p.id}">
              ${
                p.winterGuest
                  ? `<div class="winter-chip-avatar" style="font-size:22px;">❄</div>`
                  : `<img class="winter-chip-avatar" src="./assets/p${p.id}.jpg" alt="${p.name}" />`
              }
              <span>${p.name}</span>
            </button>`
            )
            .join('')}
        </div>
        <button class="btn-primary" style="width:100%;" data-act="start:winter">开始雪夜赛</button>
        <div class="modal-footnote">漫天飘雪 · 滨江暖灯 · 圣诞特邀对决</div>`;
    } else if (panel === 'duel') {
      title = '好友对战';
      body = `
        <div class="option-stack">
          <button class="btn-primary" data-act="duel:create">创建对战房间（4位房号）</button>
          <button class="btn-secondary" data-act="open:join">输入房号加入</button>
        </div>
        <div class="modal-footnote">支持手机/电脑跨设备公网实时联机，也支持本机一键打开双窗口直接开打！</div>`;
    } else if (panel === 'wait') {
      const isHost = s.duelHost;
      const transportLabel =
        this.engine.duelTransport === 'cloud'
          ? '🟢 公网实时通道已连接（手机/跨设备均可直接加入）'
          : this.engine.duelTransport === 'connecting'
            ? '🟡 正在建立公网实时通道（本机双窗口已就绪）…'
            : '🟠 公网通道重连中（当前支持同浏览器双窗口联机）';
      title = isHost ? '等待好友加入' : '正在加入好友房间';
      body = `
        <div class="code-display">${s.duelCode}</div>
        <div style="text-align:center;font-size:12.5px;margin-bottom:14px;color:var(--text-main);">${transportLabel}</div>
        <div class="option-stack">
          ${
            isHost
              ? `<button class="btn-primary" data-act="duel:copy">复制邀请链接发给好友</button>
                 <button class="btn-secondary" data-act="duel:popup">本机新开窗口立即试玩</button>`
              : `<button class="btn-secondary" data-act="close">取消加入</button>`
          }
        </div>
        <div class="modal-footnote">${
          isHost
            ? '好友点击链接，或在首页点击「好友对战 → 输入房号」填这 4 位数字即可开打'
            : '请确认房主仍停留在等待房间页面，连上后自动开局'
        }</div>`;
    } else if (panel === 'join') {
      title = '输入 4 位房间号';
      const display = (this.joinDigits + '____').slice(0, 4);
      body = `
        <div class="code-display">${display}</div>
        <div class="keypad-grid">
          ${['1', '2', '3', '4', '5', '6', '7', '8', '9', '清除', '0', '加入']
            .map((k) => {
              const act = k === '清除' ? 'join:del' : k === '加入' ? 'join:go' : `join:num:${k}`;
              const style =
                k === '加入'
                  ? 'background:var(--volt);color:#0b1815;font-weight:900;'
                  : '';
              return `<button class="keypad-btn" style="${style}" data-act="${act}">${k}</button>`;
            })
            .join('')}
        </div>`;
    } else if (panel === 'guide') {
      title = '玩法指南';
      body = `
        <div class="guide-list">
          <div class="guide-step">
            <div class="guide-num">1</div>
            <div class="guide-body">
              <h4>决胜两分（Deuce Sudden Death）</h4>
              <p>每局直接从 40-40 平分起打，净胜 2 分（AD 后再赢 1 分）即刻拿下比赛，节奏紧凑刺激。</p>
            </div>
          </div>
          <div class="guide-step">
            <div class="guide-num">2</div>
            <div class="guide-body">
              <h4>横拖跑位 · 自动切换正反手</h4>
              <p>按下并左右拖动控制站位，对齐球场底线的「正」或「反」最佳击球圈即可进入甜点区。</p>
            </div>
          </div>
          <div class="guide-step">
            <div class="guide-num">3</div>
            <div class="guide-body">
              <h4>按住蓄力 · 落地时上滑松手</h4>
              <p>长按蓄力增加球速与深度，等球弹地瞬间向上滑动松手；左右偏移决定斜线/直线落点！</p>
            </div>
          </div>
          <div class="guide-step">
            <div class="guide-num">4</div>
            <div class="guide-body">
              <h4>键盘快捷操作（桌面端同样顺手）</h4>
              <p>支持 A / D 或 ← / → 跑位，按住空格或 ↑ 蓄力，球弹地时配合方向键松手完成精准挥拍。</p>
            </div>
          </div>
        </div>
        <button class="btn-primary" style="width:100%;" data-act="close">明白了，开打！</button>`;
    } else if (panel === 'stats') {
      title = '个人战绩';
      const st = this.engine.stats;
      const total = st.wins + st.losses;
      const wr = total > 0 ? Math.round((st.wins / total) * 100) : 0;
      body = `
        <div class="stat-grid">
          <div class="stat-tile"><div class="stat-val">${st.wins}</div><div class="stat-lbl">胜场</div></div>
          <div class="stat-tile"><div class="stat-val">${wr}%</div><div class="stat-lbl">胜率（共 ${total} 场）</div></div>
          <div class="stat-tile"><div class="stat-val">${st.bestStreak}</div><div class="stat-lbl">最高连胜</div></div>
          <div class="stat-tile"><div class="stat-val">${st.bestRally}</div><div class="stat-lbl">最长回合</div></div>
          <div class="stat-tile"><div class="stat-val">${st.topSpeed || '--'}</div><div class="stat-lbl">最快球速 (km/h)</div></div>
          <div class="stat-tile"><div class="stat-val">${st.totalPerfects}</div><div class="stat-lbl">累计甜点击球</div></div>
        </div>`;
    } else if (panel === 'sound') {
      title = '声音设置';
      const mOn = this.engine.audio.musicEnabled;
      const sOn = this.engine.audio.sfxEnabled;
      body = `
        <div class="option-stack">
          <div class="option-row">
            <div class="option-main">
              <div class="option-name">球场背景音乐</div>
              <div class="option-desc">Web Audio 实时合成巡回赛与雪夜主题旋律</div>
            </div>
            <button class="toggle-pill ${mOn ? 'on' : ''}" data-act="toggle:music">${mOn ? '已开启' : '已关闭'}</button>
          </div>
          <div class="option-row">
            <div class="option-main">
              <div class="option-name">击球与欢呼音效</div>
              <div class="option-desc">甜点弦震、不同场地弹跳声与连击和弦</div>
            </div>
            <button class="toggle-pill ${sOn ? 'on' : ''}" data-act="toggle:sfx">${sOn ? '已开启' : '已关闭'}</button>
          </div>
        </div>`;
    } else if (panel === 'pause') {
      title = s.duelMode ? '好友对战菜单' : '比赛暂停';
      body = s.duelMode
        ? `<div class="option-stack">
            <button class="btn-primary" data-act="resume">返回比赛</button>
            <button class="btn-secondary" data-act="go:menu">退出房间并返回首页</button>
          </div>`
        : `<div class="option-stack">
            <button class="btn-primary" data-act="resume">继续比赛</button>
            <button class="btn-secondary" data-act="start:again">重新开局</button>
            <button class="btn-secondary" data-act="go:menu">返回首页</button>
          </div>`;
    } else if (panel === 'pass') {
      const m = this.engine.monetization;
      const w = m.wallet;
      const shareLeft = m.getShareQuotaLeftToday();
      const sku = BILLING_CONFIG.proSku;
      const fb = this.shareFeedback;
      const shareFeedbackHtml = fb
        ? `<div class="share-success-card">
            <div class="share-success-title">✓ ${fb.message}</div>
            <div class="share-link-row">
              <input id="invite-link-field" class="share-link-input" type="text" readonly value="${fb.inviteUrl}" />
              <button class="share-mini-btn" data-act="share:recopy">${fb.copiedOk ? '已复制' : '复制文案'}</button>
            </div>
            <div class="share-quick-actions">
              ${
                m.canNativeShareLink()
                  ? `<button class="share-mini-btn" data-act="share:native">打开系统分享</button>`
                  : ''
              }
              <button class="share-mini-btn" data-act="open:racket">去选高阶球拍 ›</button>
            </div>
            <div style="margin-top:7px;font-size:11.5px;color:var(--text-muted);">
              把链接粘贴发给微信好友，好友进场可免费领 +${BILLING_CONFIG.referralWelcomeBonus} 局并解锁全套球拍
            </div>
          </div>`
        : '';

      title = w.isPro ? 'DEUCE CLUB PRO' : '获取畅玩局数 & 解锁 Pro';
      body = `
        <div class="wallet-summary">
          <div>
            <div style="font-size:12px;color:var(--text-muted);">当前剩余单机额度</div>
            <div style="font-size:22px;font-weight:900;color:${w.isPro ? '#ffe285' : 'var(--volt)'};">
              ${w.isPro ? '★ 永久无限畅玩' : `${m.getTotalMatchesLeft()} 局`}
            </div>
          </div>
          <div style="text-align:right;font-size:12px;color:var(--text-muted);line-height:1.5;">
            ${
              w.isPro
                ? '全套高阶球拍已解锁<br/>专属 Pro 金标生效中'
                : `今日免费剩余 ${w.dailyLeft} 局<br/>永久结余 ${w.bonusMatches} 局 · 邀请码 ${w.myRefCode}`
            }
          </div>
        </div>

        <div class="pass-section-title">免费分享解锁（立即生效）</div>
        <div class="option-stack">
          <button class="btn-primary" data-act="share:invite">
            ${
              w.isPro
                ? `获取专属邀请链接（好友进场领 +${BILLING_CONFIG.referralWelcomeBonus} 局）`
                : `分享邀请领 +${BILLING_CONFIG.shareBonusMatches} 局并解锁球拍${
                    shareLeft > 0 ? `（今日剩 ${shareLeft} 次）` : ''
                  }`
            }
          </button>
          <button class="btn-secondary" data-act="share:poster">生成二维码战绩海报（可长按发朋友圈 / 微信群）</button>
        </div>
        ${shareFeedbackHtml}

        ${
          w.isPro
            ? ''
            : `<div class="pass-section-title">支付宝一次买断（仅此一档 · 无自动续费）</div>
               <div class="sku-card featured">
                 <div class="sku-head">
                   <div class="sku-name">${sku.name} <span class="option-pill">${sku.badge}</span></div>
                   <div class="sku-price">${sku.priceCny}</div>
                 </div>
                 <ul class="sku-perks">${sku.perks.map((p) => `<li>${p}</li>`).join('')}</ul>
                 <button class="btn-primary" style="width:100%;height:46px;font-size:15px;" data-act="pay:open">
                   支付宝 ${sku.priceCny} 永久解锁 Pro
                 </button>
               </div>`
        }

        <div class="pass-section-title">兑换码 / 福利码</div>
        <div class="redeem-row">
          <input id="redeem-code-input" class="redeem-input" type="text" placeholder="输入激活码（或体验码 XMAS2026）" autocomplete="off" />
          <button class="redeem-btn" data-act="redeem:submit">兑换</button>
        </div>
        <div class="modal-footnote" style="margin-top:8px;">${BILLING_CONFIG.supportHint}</div>`;
    } else if (panel === 'poster' && this.posterState) {
      const ps = this.posterState;
      const href = ps.objectUrl || ps.poster.dataUrl;
      const canFileShare = this.engine.monetization.canNativeShareFile(ps.poster.blob, ps.poster.filename);
      title = '高清战绩分享海报';
      body = `
        <div class="poster-reward-banner">✓ ${ps.rewardText}</div>
        <div class="poster-preview-wrap">
          <img class="poster-preview-img" src="${href}" alt="DEUCE CLUB 战绩分享海报（含微信邀请二维码）" />
        </div>
        <div class="option-stack">
          <a class="btn-primary" href="${href}" download="${ps.poster.filename}" style="text-decoration:none;">
            保存高清海报到本地 / 相册
          </a>
          ${
            canFileShare
              ? `<button class="btn-secondary" data-act="poster:native">打开系统分享图片</button>`
              : ''
          }
          <button class="btn-secondary" data-act="poster:copy">复制附带邀请文案</button>
        </div>
        <div class="modal-footnote">手机或微信内可直接长按上方海报保存到相册，好友扫码即领 +${BILLING_CONFIG.referralWelcomeBonus} 局福利</div>`;
    } else if (panel === 'checkout' && this.checkoutState) {
      const st = this.checkoutState;
      const sku = BILLING_CONFIG.proSku;
      const priceLabel = formatPayPrice(st.priceFen);
      const toneClass = st.statusTone === 'ok' ? 'ok' : st.statusTone === 'warn' ? 'warn' : '';
      let actionsHtml = '';

      if (st.phase === 'unlocked') {
        actionsHtml = `
          <button class="btn-primary" data-act="close">立即返回畅玩（无限局数）</button>
          <button class="btn-secondary" data-act="open:racket">去装备「重炮 / 旋风」球拍</button>`;
      } else if (st.phase === 'redirect' && st.canonicalUrl) {
        actionsHtml = `
          <a class="btn-primary" href="${st.canonicalUrl}/" style="text-decoration:none;">前往正式主站完成 ¥1.90 支付宝解锁</a>
          <button class="btn-secondary" data-act="open:pass">返回免费分享领局数</button>`;
      } else if (st.phase === 'static') {
        actionsHtml = `
          <button class="btn-primary" data-act="open:pass">返回免费分享领 +3 局 / 输入兑换码</button>`;
      } else if (st.phase === 'insufficient') {
        actionsHtml = `
          <button class="btn-primary" ${st.busy ? 'disabled' : ''} data-act="pay:start">
            支付宝购买 ${priceLabel}
          </button>`;
      } else if (st.phase === 'ready') {
        actionsHtml = `
          <button class="btn-primary" ${st.busy ? 'disabled' : ''} data-act="pay:unlock">
            使用 ${formatPayQuota(st.unit, st.units)} 永久解锁 Pro
          </button>`;
      } else if (st.phase === 'pending') {
        actionsHtml = `
          <button class="btn-primary" ${st.busy ? 'disabled' : ''} data-act="pay:unlock">重新核验这次解锁</button>
          <button class="btn-secondary" ${st.busy ? 'disabled' : ''} data-act="pay:check">查询订单状态</button>`;
      } else if (st.phase === 'waiting') {
        actionsHtml = `
          ${
            st.payUrl
              ? `<a class="btn-primary" href="${st.payUrl}" target="_blank" rel="noopener noreferrer" style="text-decoration:none;">打开支付宝付款（${priceLabel}）</a>`
              : `<button class="btn-primary" ${st.busy ? 'disabled' : ''} data-act="pay:start">查看原支付宝付款入口</button>`
          }
          <button class="btn-secondary" ${st.busy ? 'disabled' : ''} data-act="pay:check">我已付款，立即查询解锁</button>`;
      } else if (st.phase === 'error') {
        actionsHtml = `
          ${
            st.retryOp
              ? `<button class="btn-primary" ${st.busy ? 'disabled' : ''} data-act="pay:retry">重试</button>`
              : ''
          }
          ${
            st.showCheckBtn
              ? `<button class="btn-secondary" ${st.busy ? 'disabled' : ''} data-act="pay:check">我已付款，查询解锁</button>`
              : ''
          }
          <button class="btn-secondary" data-act="open:pass">返回上一页</button>`;
      }

      title = '支付宝解锁 DEUCE PRO';
      body = `
        <div class="pay-price-banner">
          <div>
            <div style="font-size:14px;font-weight:800;color:#fff;">${sku.name}</div>
            <div class="pay-price-sub">无限单机 · 全套球拍 · 金色 PRO 徽章</div>
          </div>
          <div style="text-align:right;">
            <div class="pay-price-val">${priceLabel}</div>
            <div class="pay-price-sub">一次买断 · 无自动续费</div>
          </div>
        </div>

        <div class="pay-status-box ${toneClass}" role="status" aria-live="polite">${st.statusText}</div>

        ${
          st.payUrl
            ? `<div class="pay-qr-wrap">
                <canvas id="pay-qr-canvas" class="pay-qr-canvas" role="img" aria-label="用支付宝扫码付款"></canvas>
                <div class="pay-qr-hint">电脑端请打开手机支付宝扫一扫 · 手机端可直接点下方按钮拉起支付宝</div>
              </div>`
            : ''
        }

        <div class="option-stack">${actionsHtml}</div>
        ${st.reference ? `<div class="pay-ref-line">订单编号：${st.reference}</div>` : ''}
        <div class="modal-footnote" style="margin-top:10px;">${BILLING_CONFIG.supportHint}</div>`;
    } else if (panel === 'pk' && s.rival) {
      title = '收到好友 PK 战书';
      const r = s.rival;
      body = `
        <div class="stat-grid">
          <div class="stat-tile"><div class="stat-val">${r.topSpeed}</div><div class="stat-lbl">好友最快球速</div></div>
          <div class="stat-tile"><div class="stat-val">${r.bestRally}</div><div class="stat-lbl">好友最长回合</div></div>
          <div class="stat-tile"><div class="stat-val">${r.perfects}</div><div class="stat-lbl">甜点击球次数</div></div>
          <div class="stat-tile"><div class="stat-val">${r.peakCombo}×</div><div class="stat-lbl">最高甜点连击</div></div>
        </div>
        <div class="option-stack">
          <button class="btn-primary" data-act="pk:accept">使用相同发球序列应战！</button>
          <button class="btn-secondary" data-act="pk:dismiss">忽略，进入自由比赛</button>
        </div>`;
    }

    return `
    <div class="modal-backdrop" data-backdrop="true">
      <div class="modal-card">
        <div class="modal-header">
          <div class="modal-title">${TENNIS_BALL_SVG}<span>${title}</span></div>
          <button class="modal-close" data-act="close" aria-label="关闭">×</button>
        </div>
        ${body}
      </div>
    </div>`;
  }

  private bindEvents(): void {
    const backdrop = this.root.querySelector<HTMLElement>('[data-backdrop="true"]');
    backdrop?.addEventListener('click', (e) => {
      if (e.target === backdrop) this.closePanel();
    });

    this.root.querySelectorAll<HTMLElement>('[data-act]').forEach((el) => {
      el.addEventListener('click', () => {
        const act = el.dataset.act || '';
        this.handleAction(act);
      });
    });

    const inviteField = this.root.querySelector<HTMLInputElement>('#invite-link-field');
    inviteField?.addEventListener('click', () => {
      inviteField.select();
    });

    const redeemInput = this.root.querySelector<HTMLInputElement>('#redeem-code-input');
    redeemInput?.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter') {
        ev.preventDefault();
        this.handleAction('redeem:submit');
      }
    });
  }

  private handleAction(act: string): void {
    const e = this.engine;
    const s = e.state;
    e.audio.unlock();

    if (act === 'close') {
      this.closePanel();
      return;
    }
    if (act === 'pause') {
      if (!s.duelMode) e.setPaused(true);
      this.openPanel('pause');
      return;
    }
    if (act === 'resume') {
      e.setPaused(false);
      this.activePanel = '';
      this.render();
      return;
    }
    if (act === 'go:menu') {
      e.closeDuel();
      e.returnToMenu();
      this.activePanel = '';
      this.render();
      return;
    }
    if (act === 'start:solo') {
      if (!e.monetization.consumeSoloMatch()) {
        this.showToast('今日免费局数已用完，分享好友立领 +3 局或 ¥1.90 永久解锁 Pro！');
        this.openPanel('pass');
        return;
      }
      this.activePanel = '';
      e.startSoloMatch(s.holiday);
      this.render();
      return;
    }
    if (act === 'start:winter') {
      if (!e.monetization.consumeSoloMatch()) {
        this.showToast('今日免费局数已用完，分享好友立领 +3 局或 ¥1.90 永久解锁 Pro！');
        this.openPanel('pass');
        return;
      }
      this.activePanel = '';
      e.startSoloMatch(true);
      this.render();
      return;
    }
    if (act === 'start:again') {
      if (!e.monetization.consumeSoloMatch()) {
        this.showToast('今日免费局数已用完，分享好友立领 +3 局或 ¥1.90 永久解锁 Pro！');
        this.openPanel('pass');
        return;
      }
      this.activePanel = '';
      e.startSoloMatch(s.holiday);
      this.render();
      return;
    }

    // === VIRAL SHARE UNLOCK (instant visible confirmation card + clipboard + native share) ===
    if (act === 'share:invite') {
      const inviteUrl = e.monetization.getInviteUrl();
      const copyText = e.monetization.buildInviteCopyText(e.stats);
      const reward = e.monetization.claimShareReward();
      this.shareFeedback = {
        grantedMatches: reward.grantedMatches,
        unlockedRackets: reward.unlockedRackets,
        message: reward.message,
        inviteUrl,
        copyText,
        copiedOk: false,
      };
      this.render();
      this.copyText(copyText, reward.message, (ok) => {
        if (this.shareFeedback) {
          this.shareFeedback.copiedOk = ok;
          if (this.activePanel === 'pass') this.render();
        }
      });
      return;
    }
    if (act === 'share:recopy') {
      const copyText = this.shareFeedback?.copyText || e.monetization.buildInviteCopyText(e.stats);
      this.copyText(copyText, '邀请文案已复制，快粘贴发给微信好友吧！', (ok) => {
        if (this.shareFeedback) {
          this.shareFeedback.copiedOk = ok;
          if (this.activePanel === 'pass') this.render();
        }
      });
      return;
    }
    if (act === 'share:native') {
      const inviteUrl = e.monetization.getInviteUrl();
      const copyText = e.monetization.buildInviteCopyText(e.stats);
      if (typeof navigator.share === 'function') {
        navigator
          .share({ title: 'DEUCE CLUB · 决胜两分网球', text: copyText, url: inviteUrl })
          .catch(() => {
            this.copyText(copyText, '已复制邀请文案，可直接粘贴到微信发送！');
          });
      }
      return;
    }

    // === QR SHARE POSTER PREVIEW MODAL (100% reliable on mobile, WeChat & desktop) ===
    if (act === 'share:poster') {
      const returnPanel = this.activePanel;
      this.showToast('正在生成高清二维码战绩海报…');
      e.monetization.renderSharePoster(s, e.stats).then((poster) => {
        if (!poster) {
          this.showToast('海报生成失败，请改用上方分享邀请链接');
          return;
        }
        const reward = e.monetization.claimShareReward();
        this.revokePosterObjectUrl();
        const objectUrl = poster.blob ? URL.createObjectURL(poster.blob) : null;
        this.posterState = {
          poster,
          objectUrl,
          rewardText:
            reward.grantedMatches > 0
              ? `海报已生成！获赠 +${reward.grantedMatches} 局畅玩能量${reward.unlockedRackets ? '并解锁全套球拍' : ''}`
              : reward.unlockedRackets
                ? '海报已生成！已永久解锁全套高阶球拍'
                : '高清二维码战绩海报已生成，可直接保存或长按转发',
          returnToPanel: returnPanel === 'pass' ? 'pass' : '',
        };
        this.activePanel = 'poster';
        this.showToast(this.posterState.rewardText);
        this.render();
      });
      return;
    }
    if (act === 'poster:copy') {
      const copyText = e.monetization.buildInviteCopyText(e.stats);
      this.copyText(copyText, '邀请文案已复制，发朋友圈/微信群配图使用效果最佳！');
      return;
    }
    if (act === 'poster:native' && this.posterState?.poster.blob) {
      const p = this.posterState.poster;
      try {
        const file = new File([p.blob!], p.filename, { type: 'image/png' });
        navigator.share({ files: [file], title: 'DEUCE CLUB 战绩海报' }).catch(() => {
          this.showToast('可点击上方按钮保存海报，或长按图片转发微信');
        });
      } catch {
        this.showToast('可点击上方按钮保存海报，或长按图片转发微信');
      }
      return;
    }

    // === SINGLE-TIER ¥1.90 ALIPAY / OPCPAY CHECKOUT ACTIONS ===
    if (act === 'pay:open') {
      this.openCheckout(null, false);
      return;
    }
    if (act === 'pay:start') {
      this.submitCheckout('start');
      return;
    }
    if (act === 'pay:check') {
      this.submitCheckout('check');
      return;
    }
    if (act === 'pay:unlock') {
      this.submitCheckout('unlock');
      return;
    }
    if (act === 'pay:retry' && this.checkoutState?.retryOp) {
      this.submitCheckout(this.checkoutState.retryOp);
      return;
    }

    if (act === 'redeem:submit') {
      const input = this.root.querySelector<HTMLInputElement>('#redeem-code-input');
      const res = e.monetization.redeemActivationCode(input?.value || '');
      this.showToast(res.message);
      if (res.ok) {
        this.render();
      }
      return;
    }
    if (act === 'share:pk') {
      const url = e.getShareUrl();
      this.copyText(url, '已复制 PK 挑战链接，发给好友比拼同序发球！');
      return;
    }
    if (act === 'pk:accept') {
      if (s.rival) {
        s.surfaceId = s.rival.surfaceId;
        s.cpuId = s.rival.cpuId;
        s.sameServe = true;
        this.activePanel = '';
        e.startSoloMatch(s.rival.holiday);
        this.render();
      }
      return;
    }
    if (act === 'pk:dismiss') {
      s.rival = null;
      this.closePanel();
      return;
    }
    if (act.startsWith('open:')) {
      e.audio.play('select');
      this.openPanel(act.slice(5) as PanelId);
      return;
    }
    if (act.startsWith('pick:')) {
      const [, kind, valStr] = act.split(':');
      e.audio.play('select');
      if (kind === 'surface' && valStr === 'winter') {
        s.holiday = true;
        s.surfaceId = 3;
        e.savePrefs();
        this.activePanel = '';
        this.render();
        return;
      }
      const val = Number(valStr);
      if (kind === 'hero') s.heroId = val;
      if (kind === 'cpu') {
        if (val === 6) {
          s.winterCpuId = 6;
          s.holiday = true;
          s.surfaceId = 3;
        } else {
          s.cpuId = val;
          s.winterCpuId = val;
        }
      }
      if (kind === 'racket') s.racketId = val;
      if (kind === 'surface') {
        s.holiday = false;
        s.surfaceId = val;
      }
      if (kind === 'winterCpu') {
        s.winterCpuId = val;
        this.render();
        return;
      }
      e.savePrefs();
      this.activePanel = '';
      this.render();
      return;
    }
    if (act.startsWith('toggle:')) {
      const kind = act.slice(7);
      if (kind === 'music') e.audio.musicEnabled = !e.audio.musicEnabled;
      if (kind === 'sfx') e.audio.sfxEnabled = !e.audio.sfxEnabled;
      e.audio.syncOptions(e.audio.musicEnabled, e.audio.sfxEnabled, s.scene === 'game' && !s.paused, s.holiday);
      e.savePrefs();
      this.render();
      return;
    }
    if (act === 'duel:create') {
      const code = generateRoomCode();
      e.openDuelRoom(code, true);
      this.openPanel('wait');
      return;
    }
    if (act === 'duel:popup') {
      const url = new URL(window.location.href);
      url.search = '';
      url.searchParams.set('room', s.duelCode);
      const win = window.open(url.toString(), '_blank', 'popup,width=520,height=840');
      if (!win) {
        this.showToast(`请手动在新标签页输入房号 ${s.duelCode}`);
      }
      return;
    }
    if (act === 'duel:copy') {
      const url = new URL(window.location.href);
      url.search = '';
      url.searchParams.set('room', s.duelCode);
      const link = url.toString();
      this.copyText(link, `邀请链接已复制（房号 ${s.duelCode}），直接发给好友即可开打！`);
      return;
    }
    if (act === 'duel:rematch') {
      e.requestDuelRematch();
      this.render();
      return;
    }
    if (act.startsWith('join:num:')) {
      if (this.joinDigits.length < 4) {
        this.joinDigits += act.slice(9);
        this.render();
      }
      return;
    }
    if (act === 'join:del') {
      this.joinDigits = this.joinDigits.slice(0, -1);
      this.render();
      return;
    }
    if (act === 'join:go') {
      if (this.joinDigits.length === 4) {
        e.openDuelRoom(this.joinDigits, false);
        this.openPanel('wait');
      } else {
        this.showToast('请输入完整 4 位房间号');
      }
    }
  }

  private copyText(text: string, okMsg: string, onDone?: (ok: boolean) => void): void {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      navigator.clipboard
        .writeText(text)
        .then(() => {
          this.showToast(okMsg);
          onDone?.(true);
        })
        .catch(() => this.fallbackCopy(text, okMsg, onDone));
    } else {
      this.fallbackCopy(text, okMsg, onDone);
    }
  }

  private fallbackCopy(text: string, okMsg: string, onDone?: (ok: boolean) => void): void {
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.focus();
      ta.select();
      const copied = document.execCommand('copy');
      ta.remove();
      this.showToast(okMsg);
      onDone?.(copied);
    } catch {
      this.showToast(okMsg);
      onDone?.(false);
    }
  }
}
