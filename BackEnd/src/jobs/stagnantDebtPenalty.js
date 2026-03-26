const cron = require('node-cron');
const Decimal = require('decimal.js');

const Group = require('../models/group');
const Expense = require('../models/expense');
const Transaction = require('../models/transaction');

function daysBetween(a, b) {
  const ms = Math.abs(new Date(a).getTime() - new Date(b).getTime());
  return Math.floor(ms / (1000 * 60 * 60 * 24));
}

function round2(n) {
  return Number(new Decimal(n || 0).toDecimalPlaces(2));
}

function scaleSplitsToPortion({ splits, totalAmount, portionAmount }) {
  const total = new Decimal(totalAmount || 0);
  const portion = new Decimal(portionAmount || 0);
  if (portion.lte(0) || total.lte(0) || !Array.isArray(splits) || splits.length === 0) {
    return [];
  }

  const scaled = [];
  let running = new Decimal(0);
  for (let i = 0; i < splits.length; i++) {
    const s = splits[i];
    const ratio = new Decimal(s.amount || 0).div(total);
    let amt = portion.mul(ratio).toDecimalPlaces(2);
    running = running.plus(amt);
    if (i === 0) {
      const correction = portion.minus(running).toDecimalPlaces(2);
      amt = amt.plus(correction);
      running = running.plus(correction);
    }
    scaled.push({ user: s.user, amount: amt.toNumber() });
  }
  return scaled;
}

async function computeBalances(groupId) {
  const group = await Group.findById(groupId);
  if (!group) return { group: null, balancesMap: new Map() };

  const expenses = await Expense.find({ group: groupId, status: 'approved' });

  // init balances for participants
  const balancesMap = new Map();
  for (const p of group.participants || []) {
    const uid = (p.user?._id || p.user).toString();
    balancesMap.set(uid, new Decimal(0));
  }

  // Same logic as API balances: only out-of-pocket portion creates debts.
  for (const exp of expenses) {
    const paidBy = exp.paidBy.toString();
    const totalAmount = new Decimal(exp.amount || 0);
    const covered = new Decimal(exp.poolCoveredAmount || 0);
    const outOfPocket = Decimal.max(totalAmount.minus(covered), 0).toDecimalPlaces(2);
    if (outOfPocket.lte(0)) continue;

    if (balancesMap.has(paidBy)) {
      balancesMap.set(paidBy, balancesMap.get(paidBy).plus(outOfPocket));
    }

    const oopSplits = scaleSplitsToPortion({
      splits: exp.splits || [],
      totalAmount: totalAmount.toNumber(),
      portionAmount: outOfPocket.toNumber(),
    });

    for (const s of oopSplits) {
      const uid = s.user.toString();
      if (!balancesMap.has(uid)) continue;
      balancesMap.set(uid, balancesMap.get(uid).minus(new Decimal(s.amount || 0)));
    }
  }

  // Apply historical penalties for determinism
  const penalties = await Transaction.find({ group: groupId, module: 'penalty', status: 'success' }).lean();
  for (const tx of penalties) {
    const debtorId = tx?.metadata?.debtorId;
    const perUser = tx?.metadata?.perUser;
    if (debtorId && balancesMap.has(String(debtorId))) {
      balancesMap.set(String(debtorId), balancesMap.get(String(debtorId)).minus(new Decimal(tx.amount || 0)));
    }
    if (Array.isArray(perUser)) {
      for (const p of perUser) {
        const uid = String(p.userId);
        if (!balancesMap.has(uid)) continue;
        balancesMap.set(uid, balancesMap.get(uid).plus(new Decimal(p.amount || 0)));
      }
    }
  }

  return { group, balancesMap };
}

async function runOnce() {
  const now = new Date();

  const groups = await Group.find({ status: { $in: ['open', 'active'] } });
  for (const group of groups) {
    const { balancesMap } = await computeBalances(group._id);

    let changed = false;

    // Build positive pool for redistribution (based on current balances)
    const positives = [];
    for (const [uid, bal] of balancesMap.entries()) {
      if (bal.gt(0)) positives.push({ uid, bal });
    }

    // Normalize participant negativeSince based on current balance
    for (const participant of group.participants || []) {
      const uid = (participant.user?._id || participant.user).toString();
      const bal = balancesMap.get(uid) || new Decimal(0);

      if (bal.gte(0)) {
        if (participant.negativeSince) {
          participant.negativeSince = undefined;
          changed = true;
        }
        continue;
      }

      // Negative
      if (!participant.negativeSince) {
        participant.negativeSince = now;
        changed = true;
        continue;
      }

      const days = daysBetween(now, participant.negativeSince);
      if (days < 30) continue;

      if (positives.length === 0) {
        // nobody to redistribute to
        participant.negativeSince = now;
        changed = true;
        continue;
      }

      const fee = new Decimal(bal.abs()).mul(new Decimal(0.01)).toDecimalPlaces(2);
      if (fee.lte(0)) {
        participant.negativeSince = now;
        changed = true;
        continue;
      }

      // Distribute fee across positive members proportionally
      const totalPos = positives.reduce((acc, p) => acc.plus(p.bal), new Decimal(0));
      if (totalPos.lte(0)) continue;

      const perUser = positives.map((p) => {
        const amt = fee.mul(p.bal).div(totalPos).toDecimalPlaces(2);
        return { userId: p.uid, amount: amt.toNumber() };
      });

      const sum = perUser.reduce((acc, p) => acc.plus(new Decimal(p.amount || 0)), new Decimal(0));
      const remainder = fee.minus(sum).toDecimalPlaces(2);
      if (!remainder.isZero() && perUser.length > 0) {
        perUser[0].amount = new Decimal(perUser[0].amount).plus(remainder).toDecimalPlaces(2).toNumber();
      }

      await Transaction.create({
        type: 'penalty',
        module: 'penalty',
        amount: fee.toNumber(),
        currency: group.currency || 'INR',
        status: 'success',
        group: group._id,
        createdBy: group.admin,
        metadata: {
          reason: 'stagnant_debt_fee',
          debtorId: uid,
          daysStale: days,
          baseNegativeBalance: round2(bal.toNumber()),
          perUser,
        },
      });

      // Reset clock after charging
      participant.negativeSince = now;
      changed = true;
    }

    if (changed) {
      await group.save();
    }
  }
}

function startStagnantDebtPenaltyJob() {
  // Runs every midnight
  cron.schedule('0 0 * * *', () => {
    runOnce().catch((err) => {
      try {
        console.error('[stagnantDebtPenalty] job failed:', err.message);
      } catch (_) {}
    });
  });

  // Run once at startup (best-effort)
  runOnce().catch(() => {});
}

module.exports = { startStagnantDebtPenaltyJob };
