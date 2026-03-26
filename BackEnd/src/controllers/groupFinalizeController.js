const Group = require("../models/group");
const Wallet = require("../models/wallet");
const SettlementRecord = require("../models/settlement");
const { toPaise, fromPaiseNumber } = require("../utils/money");

function mapToObject(m) {
  if (!m) return {};
  if (m instanceof Map) return Object.fromEntries(m.entries());
  return m;
}

exports.finalizeGroup = async (req, res) => {
  try {
    const { groupId } = req.params;

    const group = await Group.findById(groupId).populate(
      "participants.user",
      "firstName lastName emailId",
    );
    if (!group) {
      return res.status(404).json({ success: false, message: "Group not found" });
    }

    if (group.admin.toString() !== req.user._id.toString()) {
      return res
        .status(403)
        .json({ success: false, message: "Only group admin can finalize" });
    }

    // Remaining vault balance (paise)
    let wallet = null;
    if (group.poolWallet) wallet = await Wallet.findById(group.poolWallet);
    const remainingVaultPaise = wallet
      ? (Number.isInteger(wallet.balancePaise)
          ? wallet.balancePaise
          : Number(toPaise(wallet.balance) || 0))
      : Number(toPaise(group.totals?.remaining || 0) || 0);

    if (!Number.isInteger(remainingVaultPaise) || remainingVaultPaise <= 0) {
      return res.status(200).json({
        success: true,
        message: "No remaining balance to redistribute",
        remainingBalance: fromPaiseNumber(Math.max(remainingVaultPaise || 0, 0)),
        refunds: [],
      });
    }

    const participants = group.participants || [];

    // Prefer contributionMap (audit source of truth), fall back to participants.
    const contributionObj = mapToObject(group.contributionMap);
    let contributionEntries = Object.entries(contributionObj || {})
      .map(([userId, v]) => [String(userId), Number(v || 0)])
      .filter(([, v]) => Number.isInteger(v) && v > 0);

    if (contributionEntries.length === 0) {
      contributionEntries = participants
        .filter((p) => p.deposited)
        .map((p) => [
          String(p.user?._id || p.user),
          Number.isInteger(p.depositedAmountPaise)
            ? p.depositedAmountPaise
            : Number(toPaise(p.depositAmount) || 0),
        ])
        .filter(([, v]) => Number.isInteger(v) && v > 0);
    }

    const totalDepositedPaise = Number.isInteger(group.totalDepositedPaise) && group.totalDepositedPaise > 0
      ? group.totalDepositedPaise
      : contributionEntries.reduce((acc, [, v]) => acc + v, 0);

    if (!Number.isInteger(totalDepositedPaise) || totalDepositedPaise <= 0) {
      return res.status(400).json({
        success: false,
        message:
          "Cannot finalize: missing contributions (group.contributionMap / participants.depositedAmountPaise)",
      });
    }

    // Exact paise allocation:
    // base_i = floor(remaining * contrib_i / totalDeposited)
    // distribute leftover paise to largest fractional remainders (deterministic tie-break by userId).
    const calc = contributionEntries.map(([userId, contribPaise]) => {
      const numerator = remainingVaultPaise * contribPaise;
      const base = Math.floor(numerator / totalDepositedPaise);
      const rem = numerator % totalDepositedPaise;
      return { userId, contribPaise, base, rem };
    });

    let allocated = calc.reduce((acc, x) => acc + x.base, 0);
    let leftover = remainingVaultPaise - allocated;
    if (leftover < 0) leftover = 0;

    calc.sort((a, b) => {
      if (b.rem !== a.rem) return b.rem - a.rem;
      return a.userId.localeCompare(b.userId);
    });

    for (let i = 0; i < calc.length && leftover > 0; i += 1) {
      calc[i].base += 1;
      leftover -= 1;
    }

    const refunds = calc
      .map((x) => ({
        user: x.userId,
        amount: fromPaiseNumber(x.base),
        currency: group.currency || "INR",
      }))
      .filter((r) => Number(r.amount || 0) > 0);

    // Create a settlement record (calculated refunds)
    const settlement = await SettlementRecord.create({
      group: group._id,
      triggeredBy: req.user._id,
      perUser: refunds.map((r) => ({
        user: r.user,
        amount: r.amount,
        currency: r.currency,
      })),
      status: "pending",
    });

    // Mark group completed/settled and drain wallet balance to 0 (bookkeeping)
    group.status = "settled";
    group.paymentStatus = "FINAL";
    group.totals.remaining = 0;
    await group.save();

    if (wallet) {
      wallet.balancePaise = 0;
      wallet.balance = 0;
      wallet.status = "closed";
      await wallet.save();
    }

    return res.status(200).json({
      success: true,
      message: "Group finalized; refunds calculated",
      remainingBalance: fromPaiseNumber(remainingVaultPaise),
      totalInitialPool: fromPaiseNumber(totalDepositedPaise),
      refunds,
      settlement,
    });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
};
