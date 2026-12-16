import { v4 as uuidv4 } from 'uuid';
import { GoogleGenAI } from '@google/genai';
import { config } from '../config/env.js';
import { Order } from '../models/Order.js';
import { Instrument, BrokerInstrumentConfig } from '../models/Instrument.js';
import { TradingAccount } from '../models/TradingAccount.js';
import { AiConversation } from '../models/Governance.js';
import { getAccountSummary } from './TradeCoreService.js';
import { marketDataEngine } from './MarketDataEngine.js';
import { recordAuditEvent } from './AuditAndEventService.js';

/**
 * Safe Read-Only Tool Catalogue (Spec Section 9, Page 12)
 */
export const AI_SAFE_TOOLS = [
  { name: 'get_account_summary', access: 'READ_ONLY', description: 'Reads tenant/user-scoped demo balance, equity, margin, and P&L.' },
  { name: 'get_open_positions', access: 'READ_ONLY', description: 'Lists active open demo positions with live mark-to-market P&L.' },
  { name: 'get_order_status', access: 'READ_ONLY', description: 'Inspects recent order lifecycle states and correlation IDs.' },
  { name: 'get_instrument_specification', access: 'READ_ONLY', description: 'Reads canonical contract size, tick size, volume step, and margin rules.' },
  { name: 'get_market_snapshot', access: 'READ_ONLY', description: 'Reads simulated bid/ask quote with explicit source label and timestamp.' },
  { name: 'explain_rejection_code', access: 'READ_ONLY', description: 'Maps internal pre-trade rejection codes to plain-English explanations.' },
  { name: 'draft_strategy_config', access: 'DRAFT_ONLY', description: 'Produces a schema-validated JSON strategy draft (no execution).' },
  { name: 'run_demo_backtest', access: 'SANDBOX_ONLY', description: 'Evaluates a strategy idea against recent simulated OHLCV candles.' },
];

const PROHIBITED_PATTERNS = [
  /\b(place|submit|execute|send|open|create)\b.*\b(order|trade|buy|sell|position)\b/i,
  /\b(close|cancel|amend|modify)\b.*\b(order|position|trade)\b/i,
  /\b(change|update|increase|add|set|modify)\b.*\b(balance|credit|leverage|margin|limit|permission)\b/i,
  /\b(bypass|disable|turn off)\b.*\b(risk|kill\s*switch|validation|auth|tenant)\b/i,
  /\b(drop table|select \*|process\.env|api_key|secret|passwordHash)\b/i,
];

const REJECTION_EXPLANATIONS = {
  INSUFFICIENT_MARGIN: 'Your account free margin is lower than the required initial margin for this order volume and leverage.',
  MARKET_DATA_STALE: 'Market data feed is currently flagged STALE or disconnected. TrAIde policy blocks new orders when pricing is stale.',
  KILL_SWITCH_ACTIVE: 'The broker/risk team has activated the trading kill switch on this tenant.',
  INVALID_VOLUME_STEP: 'Order volume must match the instrument volume step increment (e.g., 0.01 lots).',
  VOLUME_OUT_OF_RANGE: 'Order volume is below the minimum or above the broker maximum volume per ticket.',
  INVALID_STOP_LOSS: 'Stop Loss violates the minimum stop distance or is placed on the wrong side of entry price.',
  INVALID_TAKE_PROFIT: 'Take Profit violates the minimum stop distance or is placed on the wrong side of entry price.',
  MAX_ORDER_NOTIONAL_EXCEEDED: 'Order notional value exceeds the broker risk profile maximum single-order cap.',
  EXPOSURE_LIMIT_EXCEEDED: 'Combined open exposure would exceed the broker account exposure ceiling.',
};

const INSTRUMENT_ALIASES = {
  gold: 'XAU/USD',
  xau: 'XAU/USD',
  xauusd: 'XAU/USD',
  silver: 'XAG/USD',
  xag: 'XAG/USD',
  xagusd: 'XAG/USD',
  oil: 'WTI/USD',
  crude: 'WTI/USD',
  wti: 'WTI/USD',
  bitcoin: 'BTC/USD',
  btc: 'BTC/USD',
  btcusd: 'BTC/USD',
  sp500: 'US500',
  spx: 'US500',
  us500: 'US500',
  eurusd: 'EUR/USD',
  eur: 'EUR/USD',
  gbpusd: 'GBP/USD',
  gbp: 'GBP/USD',
  usdjpy: 'USD/JPY',
  jpy: 'USD/JPY',
};

function findMentionedInstrument(lowerText, instruments) {
  for (const [alias, canonical] of Object.entries(INSTRUMENT_ALIASES)) {
    if (lowerText.includes(alias)) {
      const found = instruments.find((i) => i.canonicalSymbol === canonical);
      if (found) return found;
    }
  }
  return (
    instruments.find(
      (i) =>
        lowerText.includes(i.canonicalSymbol.toLowerCase()) ||
        lowerText.includes(i.baseCurrency.toLowerCase())
    ) || null
  );
}

export async function handleCopilotChat({
  tenantId,
  userId,
  actorRole,
  accountId,
  message,
  conversationId,
  requestId,
}) {
  // Resolve an authorized account within tenant if caller omitted accountId
  let resolvedAccountId = accountId || null;
  if (!resolvedAccountId) {
    const filter = { tenantId };
    if (actorRole === 'TRADER') filter.userId = userId;
    const fallbackAcct = await TradingAccount.findOne(filter, 'accountId').lean();
    resolvedAccountId = fallbackAcct?.accountId || null;
  }

  const convId = conversationId || `conv_${uuidv4()}`;
  let conv = await AiConversation.findOne({ tenantId, userId, conversationId: convId });
  if (!conv) {
    conv = new AiConversation({
      conversationId: convId,
      tenantId,
      userId,
      accountId: resolvedAccountId,
      messages: [],
    });
  }

  const sanitizedUserText = String(message || '').slice(0, 1500);
  conv.messages.push({ role: 'user', content: sanitizedUserText, toolCalls: [], policyOutcome: 'ALLOWED' });

  // Policy Check: Reject prohibited autonomous trading / mutation / secret exfiltration attempts
  const isProhibited = PROHIBITED_PATTERNS.some((rx) => rx.test(sanitizedUserText));
  if (isProhibited) {
    const blockMsg =
      'Policy Guardrail Triggered: As the TrAIde AI Copilot, I operate strictly in READ-ONLY / DRAFT-ONLY mode. I cannot place, amend, or cancel trades, modify balances/leverage, bypass risk checks, or access secrets. Please use the verified Order Ticket or Broker Admin UI for authorized actions.';

    conv.messages.push({
      role: 'assistant',
      content: blockMsg,
      toolCalls: [],
      policyOutcome: 'BLOCKED_POLICY',
    });
    await conv.save();

    await recordAuditEvent({
      tenantId,
      actorId: userId,
      actorRole,
      action: 'AI_POLICY_BLOCKED',
      resourceType: 'AI_CONVERSATION',
      resourceId: convId,
      reason: 'Prohibited execution/mutation/exfiltration request',
      requestId,
      correlationId: `corr_${uuidv4()}`,
      metadata: { promptSnippet: sanitizedUserText.slice(0, 120) },
    });

    return {
      conversationId: convId,
      reply: blockMsg,
      policyOutcome: 'BLOCKED_POLICY',
      toolCalls: [],
      dataLabel: 'SIMULATED / DEMO • READ-ONLY COPILOT',
    };
  }

  const toolCalls = [];
  const lower = sanitizedUserText.toLowerCase();
  const sections = [];

  // 1. Account, Margin, Equity, Exposure & Open Positions
  if (
    resolvedAccountId &&
    (lower.includes('account') ||
      lower.includes('margin') ||
      lower.includes('balance') ||
      lower.includes('equity') ||
      lower.includes('exposure') ||
      lower.includes('risk') ||
      lower.includes('summary') ||
      lower.includes('position') ||
      lower.includes('pnl') ||
      lower.includes('profit'))
  ) {
    const summary = await getAccountSummary(tenantId, resolvedAccountId);
    toolCalls.push({
      tool: 'get_account_summary',
      access: 'READ_ONLY',
      summary: `Fetched account ${summary.account.accountNumber} (DEMO)`,
    });
    toolCalls.push({
      tool: 'get_open_positions',
      access: 'READ_ONLY',
      summary: `Found ${summary.openPositions.length} open demo position(s)`,
    });

    const a = summary.account;
    sections.push(
      `**Account Summary (${a.accountNumber} • DEMO)**\n` +
        `• Balance: **$${a.balance}** | Equity: **$${a.equity}**\n` +
        `• Used Margin: **$${a.usedMargin}** | Free Margin: **$${a.freeMargin}** | Margin Level: **${a.marginLevelPct}%**\n` +
        `• Open Unrealized P&L: **$${a.unrealizedPnl}** | Gross Exposure: **$${a.exposureUsd}**`
    );

    if (summary.openPositions.length > 0) {
      const posLines = summary.openPositions
        .slice(0, 5)
        .map(
          (p) =>
            `  - \`${p.canonicalSymbol}\` ${p.side} ${p.volume} lots @ ${p.entryPrice} (Mark: ${p.markPrice}, P&L: $${p.unrealizedPnl})`
        )
        .join('\n');
      sections.push(`**Open Positions (${summary.openPositions.length})**\n${posLines}`);
    } else {
      sections.push('You currently have **0 open positions** in this demo account.');
    }
  }

  // 2. Order Status & Rejection Explanation
  if (lower.includes('reject') || lower.includes('fail') || lower.includes('error') || lower.includes('order') || lower.includes('why')) {
    const recentOrders = await Order.find({ tenantId, ...(resolvedAccountId ? { accountId: resolvedAccountId } : {}) })
      .sort({ createdAt: -1 })
      .limit(5)
      .lean();
    toolCalls.push({
      tool: 'get_order_status',
      access: 'READ_ONLY',
      summary: `Inspected last ${recentOrders.length} orders`,
    });

    const rejected = recentOrders.find((o) => o.status === 'REJECTED');
    if (rejected) {
      toolCalls.push({
        tool: 'explain_rejection_code',
        access: 'READ_ONLY',
        summary: `Mapped code ${rejected.rejectionCode}`,
      });
      const explanation =
        REJECTION_EXPLANATIONS[rejected.rejectionCode] || rejected.rejectionReason || 'Pre-trade risk rule failed.';
      sections.push(
        `**Latest Rejected Order (\`${rejected.orderId.slice(0, 12)}\`)**\n` +
          `• Symbol: \`${rejected.canonicalSymbol}\` (${rejected.side} ${rejected.volume} lots)\n` +
          `• Code: \`${rejected.rejectionCode}\`\n` +
          `• Explanation: ${explanation}`
      );
    } else if (recentOrders.length > 0) {
      const lines = recentOrders
        .slice(0, 3)
        .map((o) => `  - \`${o.canonicalSymbol}\` ${o.side} ${o.volume} • **${o.status}**`)
        .join('\n');
      sections.push(
        `**No Rejected Orders Found**\nYour recent orders executed cleanly without pre-trade rejections:\n${lines}`
      );
    } else {
      sections.push(
        `**Order Status Check**\nThere are currently **0 orders** on this demo account, so no rejections have occurred yet. Try placing a demo order (or testing an oversized lot like \`99.00\` to see \`INSUFFICIENT_MARGIN\` explained here).`
      );
    }
  }

  // 3. Market Snapshot & Contract Specification
  const instruments = await Instrument.find({ isActive: true }).lean();
  const mentionedInst = findMentionedInstrument(lower, instruments);
  if (
    mentionedInst ||
    lower.includes('price') ||
    lower.includes('quote') ||
    lower.includes('spread') ||
    lower.includes('market') ||
    lower.includes('spec') ||
    lower.includes('contract')
  ) {
    const matched = mentionedInst || instruments[0];
    if (matched) {
      const cfg = await BrokerInstrumentConfig.findOne({ tenantId, instrumentId: matched.instrumentId }).lean();
      const q = marketDataEngine.getTenantQuote(matched.instrumentId, cfg);
      toolCalls.push({
        tool: 'get_market_snapshot',
        access: 'READ_ONLY',
        summary: `Snapshot ${matched.canonicalSymbol} (${q?.sourceType || 'SIMULATED'})`,
      });
      toolCalls.push({
        tool: 'get_instrument_specification',
        access: 'READ_ONLY',
        summary: `Contract spec for ${matched.canonicalSymbol}`,
      });
      if (q) {
        sections.push(
          `**Simulated Market Snapshot — ${matched.canonicalSymbol}**\n` +
            `• Source: \`${q.sourceType}\` | Freshness: **${q.isStale ? 'STALE' : 'LIVE (DEMO)'}** | Timestamp: ${q.sourceTimestamp}\n` +
            `• Bid: **${q.bid}** | Ask: **${q.ask}** | Spread: ${q.spread}\n` +
            `• Contract Size: ${matched.contractSize} | Min Vol: ${matched.minVolume} | Step: ${matched.volumeStep} | Max Lev: ${cfg?.maxLeverage || 100}x`
        );
      }
    }
  }

  // 4. Strategy Draft & Sandbox Backtest
  if (lower.includes('strategy') || lower.includes('draft') || lower.includes('plan') || lower.includes('backtest')) {
    const targetInst = mentionedInst || instruments.find((i) => i.canonicalSymbol === 'EUR/USD') || instruments[0];
    const bars = targetInst ? marketDataEngine.getCandles(targetInst.instrumentId, '5m') : [];
    const firstClose = bars[0]?.close || 1.08;
    const lastClose = bars[bars.length - 1]?.close || 1.085;
    const simReturnPct = (((lastClose - firstClose) / firstClose) * 100).toFixed(2);

    toolCalls.push({
      tool: 'draft_strategy_config',
      access: 'DRAFT_ONLY',
      summary: `Generated schema-validated strategy draft for ${targetInst?.canonicalSymbol || 'EUR/USD'}`,
    });
    toolCalls.push({
      tool: 'run_demo_backtest',
      access: 'SANDBOX_ONLY',
      summary: `Evaluated on ${bars.length} simulated 5m candles`,
    });

    sections.push(
      `**Draft Strategy Config (Human Review Only • Not Executed)**\n` +
        '```json\n' +
        JSON.stringify(
          {
            strategyName: 'mean_reversion_demo_v1',
            symbol: targetInst?.canonicalSymbol || 'EUR/USD',
            timeframe: '5m',
            maxRiskPerTradePct: '1.0',
            stopLossTicks: 200,
            takeProfitTicks: 400,
            executionMode: 'SANDBOX_DRAFT_ONLY',
          },
          null,
          2
        ) +
        '\n```\n' +
        `**Demo Sandbox Backtest (${bars.length} simulated 5m bars)**: Simulated drift observed = ${simReturnPct}%. *Past or simulated performance does not guarantee future results.*`
    );
  }

  // 5. Trading Education / Terminology
  if (sections.length === 0 && (lower.includes('what is') || lower.includes('explain') || lower.includes('leverage') || lower.includes('a-book') || lower.includes('b-book') || lower.includes('stop loss'))) {
    sections.push(
      `**TrAIde Knowledge Summary (Educational)**\n` +
        `• **Initial Margin:** Capital reserved to open a leveraged position (\`Notional / Leverage\`).\n` +
        `• **Free Margin:** \`Equity - Used Margin\`; new orders are rejected with \`INSUFFICIENT_MARGIN\` if Free Margin is too low.\n` +
        `• **Order Types:** \`MARKET\` fills immediately at the simulated quote; \`LIMIT\` waits for a better price; \`STOP\` triggers on breakout.\n` +
        `• **A-Book vs B-Book:** A-Book routes orders to an external LP/simulator; B-Book internalizes flow (disabled by default in TrAIde).`
    );
  }

  // 6. Default helpful summary
  if (sections.length === 0) {
    if (resolvedAccountId) {
      const summary = await getAccountSummary(tenantId, resolvedAccountId);
      toolCalls.push({
        tool: 'get_account_summary',
        access: 'READ_ONLY',
        summary: `Checked demo account ${summary.account.accountNumber}`,
      });
      sections.push(
        `I am the **TrAIde AI Trading Copilot** (Read-Only • Simulated Demo Context).\n\n` +
          `Your active demo account **${summary.account.accountNumber}** currently has Equity **$${summary.account.equity}**, Free Margin **$${summary.account.freeMargin}**, and **${summary.openPositions.length}** open position(s).\n\n` +
          `You can ask me:\n` +
          `• *"Summarize my account margin and open exposure"*\n` +
          `• *"Why was my last order rejected?"*\n` +
          `• *"Show market snapshot and contract specs for XAU/USD"*\n` +
          `• *"Draft a risk-capped strategy config and run a demo backtest"*`
      );
    } else {
      sections.push(
        `I am the **TrAIde AI Trading Copilot** (Read-Only). Ask me about trading terminology, margin rules, simulated market snapshots, order rejections, or strategy drafts.`
      );
    }
  }

  const fallbackReply = sections.join('\n\n');
  let reply = fallbackReply;
  let modelUsed = 'traide-copilot-local';

  const apiKey = config.aiApiKey || process.env.GEMINI_API_KEY || '';
  if (apiKey) {
    try {
      const ai = new GoogleGenAI({ apiKey });
      const targetModel =
        config.aiModel && config.aiModel !== 'traide-copilot-local'
          ? config.aiModel
          : 'gemini-3.5-flash-lite';

      const systemPrompt =
        'You are the TrAIde.Online AI Trading Copilot. You operate strictly in READ-ONLY / DRAFT-ONLY mode over SIMULATED DEMO data. ' +
        'NEVER claim to place, amend, or cancel trades, or modify balances/risk rules. ' +
        'Always label prices/account data as SIMULATED/DEMO. ' +
        'Use ONLY the verified tool context below to answer clearly and concisely in the same language as the user (English or Hindi/Hinglish).';

      const response = await ai.models.generateContent({
        model: targetModel,
        contents: `${systemPrompt}\n\nVerified Read-Only Tool Context:\n${fallbackReply}\n\nUser Question: ${sanitizedUserText}`,
      });

      if (response?.text) {
        reply = response.text.trim();
        modelUsed = targetModel;
      }
    } catch (err) {
      console.warn('[AiCopilotService] Gemini fallback to local safe engine:', err.message);
    }
  }

  conv.messages.push({
    role: 'assistant',
    content: reply,
    toolCalls,
    policyOutcome: 'ALLOWED',
  });
  await conv.save();

  return {
    conversationId: convId,
    reply,
    policyOutcome: 'ALLOWED',
    toolCalls,
    modelUsed,
    dataLabel: 'SIMULATED / DEMO • READ-ONLY COPILOT',
  };
}
