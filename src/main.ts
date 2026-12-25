import './ui/styles.css';
import { MatchEngine } from './engine/match';
import { decodeChallengeCode } from './engine/multiplayer';
import { PayClient } from './engine/pay-client';
import { CourtRenderer } from './engine/renderer';
import { UIOverlay } from './ui/overlay';

const canvas = document.getElementById('court-canvas') as HTMLCanvasElement;
const uiRoot = document.getElementById('ui-layer') as HTMLElement;
const toastBar = document.getElementById('toast-bar') as HTMLElement;
const ctx = canvas.getContext('2d')!;

let viewportW = window.innerWidth;
let viewportH = window.innerHeight;

const renderer = new CourtRenderer();
const payClient = new PayClient();
let overlay: UIOverlay;

const engine = new MatchEngine((ev, msg) => {
  if (ev === 'duel_ready') {
    overlay.activePanel = '';
    overlay.showToast('好友已加入，决胜两分开始！');
    overlay.render();
  } else if (ev === 'duel_status') {
    if (overlay.activePanel === 'wait') overlay.render();
  } else if (ev === 'scene') {
    overlay.render();
  } else if (ev === 'toast' && msg) {
    overlay.showToast(msg);
  }
});

overlay = new UIOverlay(uiRoot, toastBar, engine, payClient);

function resizeCanvas(): void {
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  viewportW = window.innerWidth;
  viewportH = window.innerHeight;
  canvas.width = Math.round(viewportW * dpr);
  canvas.height = Math.round(viewportH * dpr);
  canvas.style.width = `${viewportW}px`;
  canvas.style.height = `${viewportH}px`;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
}

resizeCanvas();
window.addEventListener('resize', resizeCanvas);

// Pointer gesture wiring for court play
let activePointerId: number | null = null;

canvas.addEventListener('contextmenu', (e) => e.preventDefault());
canvas.addEventListener('pointerdown', (e) => {
  if (e.button !== 0 || activePointerId !== null) return;
  if (engine.state.scene !== 'game' || engine.state.paused) return;
  e.preventDefault();
  activePointerId = e.pointerId;
  canvas.setPointerCapture(e.pointerId);
  engine.onPointerDown(e.pointerId, e.clientX, e.clientY, viewportW, e.timeStamp);
});

canvas.addEventListener('pointermove', (e) => {
  if (activePointerId !== e.pointerId) return;
  engine.onPointerMove(e.pointerId, e.clientX, e.clientY, viewportW, e.timeStamp);
});

const endPointer = (e: PointerEvent) => {
  if (activePointerId !== e.pointerId) return;
  activePointerId = null;
  engine.onPointerUp(e.pointerId, e.clientX, e.clientY, viewportW);
};
canvas.addEventListener('pointerup', endPointer);
canvas.addEventListener('pointercancel', () => {
  activePointerId = null;
  engine.clearGesture();
});

// Keyboard shortcuts (Escape pause/close + Arrow/WASD/Space desktop play)
window.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    if (overlay.activePanel) {
      overlay.closePanel();
    } else if (engine.state.scene === 'game' && !engine.state.duelMode) {
      engine.setPaused(true);
      overlay.openPanel('pause');
    }
    return;
  }
  if (!overlay.activePanel && engine.state.scene === 'game') {
    if (['Space', 'ArrowUp', 'ArrowLeft', 'ArrowRight'].includes(e.code)) {
      e.preventDefault();
    }
    engine.onKeyDown(e.code);
  }
});

window.addEventListener('keyup', (e) => {
  engine.onKeyUp(e.code);
});

document.addEventListener('visibilitychange', () => {
  if (document.hidden && engine.state.scene === 'game' && !engine.state.duelMode) {
    engine.setPaused(true);
    overlay.openPanel('pause');
  }
});

window.addEventListener('pagehide', () => {
  if (engine.state.duelMode) engine.closeDuel();
});

// Parse URL deep-links (?room=XXXX for Friend Duel, ?pk=... for Challenge, ?ref=... for Referral, ?pay=return for Alipay)
const params = new URLSearchParams(window.location.search);
const roomCode = params.get('room');
const pkCode = params.get('pk');
const refCode = params.get('ref');
const payState = params.get('pay');
const payReturnOrder = params.get('order');

if (refCode) {
  const refMsg = engine.monetization.claimIncomingReferral(refCode);
  if (refMsg) {
    overlay.showToast(refMsg);
  }
}

if (roomCode && /^\d{4}$/.test(roomCode)) {
  engine.openDuelRoom(roomCode, false);
  overlay.activePanel = 'wait';
} else if (pkCode) {
  const report = decodeChallengeCode(pkCode);
  if (report) {
    engine.state.rival = report;
    overlay.activePanel = 'pk';
  }
}

overlay.render();

// Sync OPCPay backend policy + restore server-verified Pro session (or handle Alipay return callback)
payClient.fetchConfig().then(async (policy) => {
  if (policy.mode === 'live') {
    try {
      const sess = await payClient.ensureGuestSession();
      if (sess.isPro && !engine.monetization.wallet.isPro) {
        engine.monetization.applyServerProGrant(sess.reference || '');
        overlay.render();
      }
    } catch {
      // Ignore silent background sync errors
    }

    if (payState === 'return') {
      const clean = new URL(window.location.href);
      clean.searchParams.delete('pay');
      clean.searchParams.delete('order');
      window.history.replaceState({}, '', clean.toString());
      if (!engine.monetization.wallet.isPro) {
        overlay.openCheckout(payReturnOrder, true);
      }
    }
  }
});

// Main 60 FPS animation loop
let lastFrameMs = performance.now();
function loop(nowMs: number): void {
  const dt = Math.min(0.05, Math.max(0.001, (nowMs - lastFrameMs) / 1000));
  lastFrameMs = nowMs;
  engine.update(dt);
  renderer.render(ctx, viewportW, viewportH, engine.state, dt, engine.monetization.wallet.isPro);
  requestAnimationFrame(loop);
}

requestAnimationFrame(loop);
