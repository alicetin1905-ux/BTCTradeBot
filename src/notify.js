// Phone alerts via ntfy (https://ntfy.sh): one push per trade event — entry,
// exit, stop trailed. Subscribe to the topic in the ntfy app to receive them.
//
// Topic: NTFY_TOPIC from the environment / .env, else config.NOTIFY.NTFY_TOPIC;
// NTFY_TOPIC=off turns alerts off. The topic name is effectively the password
// (anyone who knows it can read and post), but everything it carries is also
// on the public dashboard. A failed push is logged and never stops a run.
'use strict';

const config = require('../config');

const px = (x) => require('./format').price(x, 1);
function money(x) { return `${x < 0 ? '-' : '+'}$${Math.abs(x).toFixed(2)}`; }

// Turns run events into ntfy messages. Holds, info lines and the "P&L record
// pending" placeholder (followed by the real exit) are left out; a trailed
// stop is sent quietly.
function messagesFor(events, st) {
  const out = [];
  for (const ev of events) {
    if (ev.type === 'enter') {
      const dir = ev.bias === 1 ? 'LONG' : 'SHORT';
      out.push({
        title: ev.part === 2 ? `${config.COIN} 2nd ${dir} opened @ ${px(ev.entry)} — now 2 ${config.COIN} ${dir}S open` : `${config.COIN} ${dir} opened @ ${px(ev.entry)}`,
        message: (ev.setup
          ? `${ev.setup === 'pullback' ? `Trend pullback (${ev.bias === 1 ? 'uptrend, back above EMA20' : 'downtrend, back below EMA20'})` : ev.setup === 'emacross' ? `EMA20 crossed ${ev.bias === 1 ? 'above' : 'below'} EMA50 with the trend` : `Breakout of the 20-candle ${ev.bias === 1 ? 'high' : 'low'} with the trend`}; the learner expects ${ev.expR == null ? '?' : (ev.expR >= 0 ? '+' : '') + ev.expR.toFixed(2) + ' R'} (4H close ${px(ev.close)})\n`
          : ev.pullback
          ? `Trend pullback: ${ev.bias === 1 ? 'uptrend' : 'downtrend'} (EMA50 ${ev.bias === 1 ? 'above' : 'below'} EMA200), the 4H candle touched EMA20 and closed back ${ev.bias === 1 ? 'above' : 'below'} it (4H close ${px(ev.close)})\n`
          : ev.breakout != null
          ? `4H close ${px(ev.close)} broke the ${config.CHANNEL_N}-candle ${ev.bias === 1 ? 'high' : 'low'} ${px(ev.breakout)}\n`
          : ev.flipFrom == null
            ? `ATLAS score reached ${ev.score > 0 ? '+' : ''}${ev.score} (extreme level ±${config.EXTREME_SCORE}, 4H close ${px(ev.close)})\n`
            : ev.jump
              ? `ATLAS score jumped ${ev.flipFrom > 0 ? '+' : ''}${ev.flipFrom} → ${ev.score > 0 ? '+' : ''}${ev.score} in one 4H candle (jump level ${config.JUMP_SCORE}, 4H close ${px(ev.close)})\n`
              : `ATLAS score swung ${ev.flipFrom > 0 ? '+' : ''}${ev.flipFrom} → ${ev.score > 0 ? '+' : ''}${ev.score} within ${config.FLIP_WINDOW * 4}h (4H close ${px(ev.close)})\n`) +
          (ev.takeProfit
            ? `Stop ${px(ev.stop)} · take profit ${px(ev.takeProfit)} (fixed) · ${ev.qty} ${config.COIN} ($${ev.notional.toFixed(0)}) · loss at stop $${ev.riskAmt.toFixed(0)}`
            : `Stop ${px(ev.stop)} (trails ${config.TRAIL_ATR}x ATR${ev.safetyStop ? ', watched on the real price; OKX safety stop ' + px(ev.safetyStop) : ''}) · ${ev.qty} ${config.COIN} ($${ev.notional.toFixed(0)}) · loss at stop $${ev.riskAmt.toFixed(0)}`
              + (ev.riskMult < 1 ? `\nRisk ${+(config.PORTFOLIO.RISK_PCT * ev.riskMult).toFixed(2)}% instead of ${config.PORTFOLIO.RISK_PCT}%: the learner's self-check says '${ev.guard}'` : '')),
        tags: [ev.bias === 1 ? 'chart_with_upwards_trend' : 'chart_with_downwards_trend'],
      });
    } else if (ev.type === 'exit' && !/record pending/.test(ev.reason)) {
      const part = /\(part (\d)\)/.exec(ev.reason);
      out.push({
        title: part ? `${config.COIN} position ${part[1]} closed ${money(ev.pnl)}` : `${config.COIN} closed ${money(ev.pnl)}`,
        message: `${ev.reason}${ev.price ? ' @ ' + px(ev.price) : ''}`,
        tags: [ev.pnl >= 0 ? 'white_check_mark' : 'x'],
      });
    } else if (ev.type === 'info' && /^stop trailed/.test(ev.reason)) {
      out.push({ title: `${config.COIN} stop trailed`, message: ev.reason.replace(/^stop trailed /, 'Stop '), tags: ['lock'], priority: 2 });
    } else if (ev.type === 'error') {
      out.push({ title: `${config.COIN} bot error`, message: ev.reason, tags: ['warning'] });
    }
  }
  if (out.length && st) {
    // How many positions this coin still has, so a second one (or the one left after a close) is never a surprise.
    const parts = [st.position, st.position2].filter(Boolean);
    const openLine = 'position' in st
      ? `\n${parts.length ? `${parts.length} ${config.COIN} position${parts.length > 1 ? 's' : ''} open: ` + parts.map((p, i) => `#${i + 1} ${p.bias === 1 ? 'long' : 'short'} @ ${px(p.entry)}, stop ${px(p.stop)}`).join(' · ') : `No ${config.COIN} position open`}`
      : '';
    const foot = `${openLine}\nBalance $${st.account.balance.toFixed(2)}`;
    for (const m of out) m.message += foot;
  }
  return out;
}

function topic() {
  const t = (process.env.NTFY_TOPIC || config.NOTIFY.NTFY_TOPIC || '').trim();
  return /^(off|none|false|0)?$/i.test(t) ? null : t;
}

async function send(events, st, opts) {
  return push(messagesFor(events, st), opts);
}

// Posts ready-made { title, message, tags } messages; returns how many went out.
async function push(messages, { fetchImpl = fetch, log = console.log } = {}) {
  const t = topic();
  if (!t) return 0;
  let sent = 0;
  for (const m of messages) {
    try {
      const res = await fetchImpl(config.NOTIFY.SERVER, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ topic: t, click: config.NOTIFY.CLICK_URL, ...m }),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      sent++;
    } catch (err) {
      log(`ntfy push failed (${m.title}): ${err.message}`);
    }
  }
  return sent;
}

module.exports = { send, push, messagesFor, topic };
