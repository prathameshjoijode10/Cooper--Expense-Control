const { fromPaiseNumber } = require('./money');

function ensureContributionMap(group) {
  if (!group.contributionMap) group.contributionMap = new Map();
}

function getMapValue(map, key) {
  if (!map) return 0;
  // Mongoose Map can be accessed via get/set
  if (typeof map.get === 'function') return Number(map.get(String(key)) || 0);
  return Number(map[String(key)] || 0);
}

function setMapValue(map, key, value) {
  if (typeof map.set === 'function') map.set(String(key), Number(value || 0));
  else map[String(key)] = Number(value || 0);
}

function syncGlobalBalances({ group, poolWallet }) {
  // Invariant: totalDepositedPaise - totalVaultDeductedPaise === wallet.balancePaise
  const deposited = Number(group.totalDepositedPaise || 0);
  const deducted = Number(group.totalVaultDeductedPaise || 0);
  const expected = Math.max(deposited - deducted, 0);

  if (poolWallet) {
    poolWallet.balancePaise = expected;
    poolWallet.balance = fromPaiseNumber(expected);
  }

  // Keep legacy fields in sync for UI
  group.totalDeposited = fromPaiseNumber(deposited);
  group.totals = group.totals || {};
  group.totals.deposited = fromPaiseNumber(deposited);
  group.totals.remaining = fromPaiseNumber(expected);

  const spentPaise = Number(group.totalSpentPaise || 0);
  group.totals.spent = fromPaiseNumber(spentPaise);

  // NOTE: totals.spent is not strictly vault-deducted; keep as-is and update elsewhere.
  group.poolAmount = group.totals.deposited;

  return { expectedVaultBalancePaise: expected };
}

function applyDeposit({ group, userId, amountPaise }) {
  const amt = Math.max(Number(amountPaise || 0), 0);
  if (!amt) return;

  ensureContributionMap(group);
  const prev = getMapValue(group.contributionMap, userId);
  setMapValue(group.contributionMap, userId, prev + amt);

  group.totalDepositedPaise = Number(group.totalDepositedPaise || 0) + amt;
}

module.exports = { syncGlobalBalances, applyDeposit };
