import { v4 as uuidv4 } from 'uuid';
import { LedgerJournal } from '../models/LedgerJournal.js';
import { TradingAccount } from '../models/TradingAccount.js';
import { d } from '../utils/decimal.js';
import { publishDomainEvent } from './AuditAndEventService.js';

/**
 * Validates double-entry invariant: total DEBITS === total CREDITS per currency.
 */
export function validateBalancedLines(lines, expectedCurrency) {
  if (!Array.isArray(lines) || lines.length < 2) {
    throw new Error('LEDGER_INVARIANT_ERROR: Journal must have at least 2 balanced lines.');
  }
  let debits = d(0);
  let credits = d(0);

  for (const line of lines) {
    if (line.currency !== expectedCurrency) {
      throw new Error(`LEDGER_INVARIANT_ERROR: Currency mismatch (${line.currency} vs ${expectedCurrency}).`);
    }
    const amt = d(line.amount);
    if (amt.lte(0)) {
      throw new Error('LEDGER_INVARIANT_ERROR: Journal line amount must be positive.');
    }
    if (line.direction === 'DEBIT') {
      debits = debits.plus(amt);
    } else if (line.direction === 'CREDIT') {
      credits = credits.plus(amt);
    } else {
      throw new Error(`LEDGER_INVARIANT_ERROR: Invalid direction ${line.direction}.`);
    }
  }

  if (!debits.equals(credits)) {
    throw new Error(
      `LEDGER_INVARIANT_ERROR: Unbalanced journal (Debits=${debits.toFixed(4)}, Credits=${credits.toFixed(4)}).`
    );
  }
}

/**
 * Post an immutable double-entry journal and derive the updated TradingAccount balance.
 * Never update TradingAccount.balance without calling postLedgerJournal.
 */
export async function postLedgerJournal({
  tenantId,
  accountId,
  currency = 'USD',
  entryType,
  description,
  sourceEvent,
  actorId,
  correlationId,
  idempotencyKey,
  lines,
  clientBalanceDelta, // signed decimal string affecting CLIENT_CASH_DEMO
  reversesJournalId = null,
}) {
  validateBalancedLines(lines, currency);

  const existing = await LedgerJournal.findOne({ tenantId, accountId, idempotencyKey }).lean();
  if (existing) {
    return existing;
  }

  const account = await TradingAccount.findOne({ tenantId, accountId });
  if (!account) {
    throw new Error(`ACCOUNT_NOT_FOUND: ${accountId}`);
  }

  const currentBal = d(account.balance);
  const delta = d(clientBalanceDelta || '0');
  const nextBalance = currentBal.plus(delta).toFixed(2);

  const journal = await LedgerJournal.create({
    journalId: `jrn_${uuidv4()}`,
    tenantId,
    accountId,
    currency,
    entryType,
    description,
    sourceEvent,
    actorId,
    correlationId: correlationId || `corr_${uuidv4()}`,
    idempotencyKey,
    lines: lines.map((l) => ({
      ledgerAccount: l.ledgerAccount,
      direction: l.direction,
      amount: d(l.amount).toFixed(2),
      currency: l.currency,
    })),
    balanceAfter: nextBalance,
    reversesJournalId,
    postedAt: new Date(),
  });

  account.balance = nextBalance;
  account.lastLedgerSequence = (account.lastLedgerSequence || 0) + 1;
  await account.save();

  await publishDomainEvent({
    eventType: 'ledger.journal_posted',
    tenantId,
    aggregateId: journal.journalId,
    correlationId: journal.correlationId,
    payload: {
      accountId,
      entryType,
      delta: delta.toFixed(2),
      balanceAfter: nextBalance,
      currency,
    },
  });

  return journal.toObject();
}

/**
 * Helper for standard cash movement affecting client demo account balance.
 * Positive delta: DEBIT BROKER_DEMO_TREASURY, CREDIT CLIENT_CASH_DEMO
 * Negative delta: DEBIT CLIENT_CASH_DEMO, CREDIT contraAccount
 */
export async function postClientCashMovement({
  tenantId,
  accountId,
  currency = 'USD',
  entryType,
  amountSigned,
  contraAccount,
  description,
  sourceEvent,
  actorId,
  correlationId,
  idempotencyKey,
}) {
  const delta = d(amountSigned);
  if (delta.isZero()) return null;

  const absAmt = delta.abs().toFixed(2);
  const lines = delta.gt(0)
    ? [
        { ledgerAccount: contraAccount, direction: 'DEBIT', amount: absAmt, currency },
        { ledgerAccount: 'CLIENT_CASH_DEMO', direction: 'CREDIT', amount: absAmt, currency },
      ]
    : [
        { ledgerAccount: 'CLIENT_CASH_DEMO', direction: 'DEBIT', amount: absAmt, currency },
        { ledgerAccount: contraAccount, direction: 'CREDIT', amount: absAmt, currency },
      ];

  return postLedgerJournal({
    tenantId,
    accountId,
    currency,
    entryType,
    description,
    sourceEvent,
    actorId,
    correlationId,
    idempotencyKey,
    lines,
    clientBalanceDelta: delta.toFixed(2),
  });
}
