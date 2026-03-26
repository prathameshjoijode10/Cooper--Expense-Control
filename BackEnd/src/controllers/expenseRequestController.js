const Decimal = require("decimal.js");
const mongoose = require("mongoose");

const ExpenseRequest = require("../models/expenseRequest");
const Expense = require("../models/expense");
const Group = require("../models/group");
const Wallet = require("../models/wallet");
const { toPaise, fromPaiseNumber } = require("../utils/money");
const { syncGlobalBalances } = require("../utils/syncGlobalBalances");

function majorityCount(n) {
  return Math.floor(n / 2) + 1;
}

function getVetoThreshold() {
  const raw = process.env.VETO_THRESHOLD;
  if (raw === undefined || raw === null || raw === "") return 2000;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : 2000;
}

function computeSplits({ method, amount, participants, inputSplits }) {
  const total = new Decimal(amount);
  const splits = [];

  if (method === "equal") {
    const n = participants.length;
    if (!n) throw new Error("No participants to split between");
    const each = total.div(n);
    for (let i = 0; i < n; i++) {
      let amt = each.toDecimalPlaces(2);
      if (i === 0) {
        const correction = total.minus(each.mul(n)).toDecimalPlaces(2);
        amt = amt.plus(correction);
      }
      splits.push({ user: participants[i], amount: amt.toNumber() });
    }
    return splits;
  }

  if (method === "exact") {
    let sum = new Decimal(0);
    for (const s of inputSplits) sum = sum.plus(new Decimal(s.amount));
    if (!sum.equals(total)) throw new Error("Split amounts must sum to total");
    for (const s of inputSplits) {
      splits.push({
        user: s.user,
        amount: Number(new Decimal(s.amount).toDecimalPlaces(2)),
      });
    }
    return splits;
  }

  if (method === "percent") {
    let percentSum = new Decimal(0);
    for (const s of inputSplits) percentSum = percentSum.plus(new Decimal(s.percent));
    if (!percentSum.equals(new Decimal(100))) {
      throw new Error("Percent splits must sum to 100");
    }

    let running = new Decimal(0);
    for (let i = 0; i < inputSplits.length; i++) {
      const s = inputSplits[i];
      let amt = total.mul(new Decimal(s.percent).div(100)).toDecimalPlaces(2);
      running = running.plus(amt);
      if (i === 0) {
        const correction = total.minus(running).toDecimalPlaces(2);
        amt = amt.plus(correction);
      }
      splits.push({ user: s.user, amount: amt.toNumber(), percent: Number(s.percent) });
    }
    return splits;
  }

  if (method === "shares") {
    let shareSum = new Decimal(0);
    for (const s of inputSplits) shareSum = shareSum.plus(new Decimal(s.shares));
    if (shareSum.isZero()) throw new Error("Total shares must be > 0");

    let running = new Decimal(0);
    for (let i = 0; i < inputSplits.length; i++) {
      const s = inputSplits[i];
      let amt = total.mul(new Decimal(s.shares).div(shareSum)).toDecimalPlaces(2);
      running = running.plus(amt);
      if (i === 0) {
        const correction = total.minus(running).toDecimalPlaces(2);
        amt = amt.plus(correction);
      }
      splits.push({ user: s.user, amount: amt.toNumber(), shares: Number(s.shares) });
    }
    return splits;
  }

  throw new Error("Unknown split method");
}

async function ensureMember(group, userId) {
  const isMember = (group.participants || []).some(
    (p) => (p.user?._id || p.user).toString() === userId.toString(),
  );
  if (!isMember) {
    const err = new Error("Not a participant of this group");
    err.statusCode = 403;
    throw err;
  }
}

exports.initiateExpense = async (req, res) => {
  try {
    const { groupId } = req.params;
    const {
      title,
      amount,
      currency,
      splitMethod = "equal",
      splits = [],
      bill,
    } = req.body;

    const vetoThreshold = getVetoThreshold();
    const amountPaise = toPaise(amount);
    if (!Number.isInteger(amountPaise) || amountPaise <= 0) {
      return res.status(400).json({ success: false, message: "Invalid amount" });
    }

    const numericAmount = fromPaiseNumber(amountPaise);

    const session = await mongoose.startSession();
    let directExpense;
    let expenseRequest;
    let mode = "GOVERNED";

    try {
      await session.withTransaction(async () => {
      const group = await Group.findById(groupId).session(session);
      if (!group) {
        const err = new Error("Group not found");
        err.statusCode = 404;
        throw err;
      }

      await ensureMember(group, req.user._id);
      const participants = (group.participants || []).map((p) => p.user);
      const votesNeeded = majorityCount(participants.length);

      // If below threshold, authorize immediately as a normal expense
      if (numericAmount <= vetoThreshold) {
        mode = "DIRECT";

        let poolWallet = null;
        if (group.poolWallet) {
          poolWallet = await Wallet.findById(group.poolWallet).session(session);
        }
        if (!poolWallet) {
          const err = new Error("Missing pool wallet");
          err.statusCode = 500;
          throw err;
        }

        const computedSplits = computeSplits({
          method: splitMethod,
          amount: numericAmount,
          participants,
          inputSplits: splits,
        });

        const currentVaultPaise = Number.isInteger(poolWallet.balancePaise)
          ? poolWallet.balancePaise
          : Number(toPaise(poolWallet.balance) || 0);
        const coveredPaise = Math.min(amountPaise, Math.max(currentVaultPaise, 0));

        const created = await Expense.create(
          [
            {
              group: group._id,
              title: typeof title === "string" ? title.trim() : "",
              amount: numericAmount,
              amountPaise,
              poolCoveredAmount: fromPaiseNumber(coveredPaise),
              poolCoveredAmountPaise: coveredPaise,
              currency: currency || group.currency || "INR",
              paidBy: req.user._id,
              splitMethod,
              splits: computedSplits,
              bill,
              status: "approved",
              approvedBy: req.user._id,
            },
          ],
          { session },
        );
        directExpense = created[0];

        group.totalVaultDeductedPaise = Number(group.totalVaultDeductedPaise || 0) + coveredPaise;
        group.totalSpentPaise = Number(group.totalSpentPaise || 0) + amountPaise;
        syncGlobalBalances({ group, poolWallet });
        await group.save({ session });
        await poolWallet.save({ session });

        return;
      }

      // High value: create request, locked pending approvals
      expenseRequest = await ExpenseRequest.create(
        [
          {
            group: group._id,
            title: typeof title === "string" ? title.trim() : "",
            amount: numericAmount,
            currency: currency || group.currency || "INR",
            requestedBy: req.user._id,
            splitMethod,
            splits,
            bill: bill || null,
            vetoThreshold,
            votesNeeded,
            approvedBy: [req.user._id],
            status: "PENDING_APPROVAL",
          },
        ],
        { session },
      );
      expenseRequest = expenseRequest[0];
      });
    } finally {
      session.endSession();
    }

    if (mode === "DIRECT") {
      return res.status(201).json({ success: true, mode: "DIRECT", expense: directExpense });
    }

    return res.status(202).json({
      success: true,
      mode: "GOVERNED",
      message: "Expense request created and pending approval",
      expenseRequest,
    });
  } catch (err) {
    const status = err?.statusCode || 400;
    return res.status(status).json({ success: false, message: err.message });
  }
};

exports.approveExpense = async (req, res) => {
  try {
    const { groupId, expenseRequestId } = req.params;

    const session = await mongoose.startSession();
    let responsePayload = null;

    try {
      await session.withTransaction(async () => {
      const group = await Group.findById(groupId).session(session);
      if (!group) {
        const err = new Error("Group not found");
        err.statusCode = 404;
        throw err;
      }

      await ensureMember(group, req.user._id);

      const er = await ExpenseRequest.findById(expenseRequestId).session(session);
      if (!er || er.group.toString() !== groupId.toString()) {
        const err = new Error("Expense request not found");
        err.statusCode = 404;
        throw err;
      }

      if (er.status !== "PENDING_APPROVAL") {
        const err = new Error(`Request is ${er.status}`);
        err.statusCode = 400;
        throw err;
      }

      const alreadyApproved = (er.approvedBy || []).some(
        (u) => u.toString() === req.user._id.toString(),
      );
      if (alreadyApproved) {
        responsePayload = {
          status: 200,
          body: { success: true, message: "Already approved", expenseRequest: er },
        };
        return;
      }

      er.approvedBy.push(req.user._id);

      const participants = (group.participants || []).map((p) => p.user);
      const votesNeeded = majorityCount(participants.length);
      er.votesNeeded = votesNeeded;

      if (er.approvedBy.length >= votesNeeded) {
        let poolWallet = null;
        if (group.poolWallet) {
          poolWallet = await Wallet.findById(group.poolWallet).session(session);
        }
        if (!poolWallet) {
          const err = new Error("Missing pool wallet");
          err.statusCode = 500;
          throw err;
        }

        const amountPaise = toPaise(er.amount);
        if (!Number.isInteger(amountPaise) || amountPaise <= 0) {
          const err = new Error("Invalid amount");
          err.statusCode = 400;
          throw err;
        }
        const numericAmount = fromPaiseNumber(amountPaise);

        const computedSplits = computeSplits({
          method: er.splitMethod,
          amount: numericAmount,
          participants,
          inputSplits: er.splits || [],
        });

        const currentVaultPaise = Number.isInteger(poolWallet.balancePaise)
          ? poolWallet.balancePaise
          : Number(toPaise(poolWallet.balance) || 0);
        const coveredPaise = Math.min(amountPaise, Math.max(currentVaultPaise, 0));

        const created = await Expense.create(
          [
            {
              group: group._id,
              title: er.title,
              amount: numericAmount,
              amountPaise,
              poolCoveredAmount: fromPaiseNumber(coveredPaise),
              poolCoveredAmountPaise: coveredPaise,
              currency: er.currency || group.currency || "INR",
              paidBy: er.requestedBy,
              splitMethod: er.splitMethod,
              splits: computedSplits,
              bill: er.bill,
              status: "approved",
              approvedBy: req.user._id,
            },
          ],
          { session },
        );
        const expense = created[0];

        er.status = "AUTHORIZED";
        er.authorizedAt = new Date();
        er.expense = expense._id;

        group.totalVaultDeductedPaise = Number(group.totalVaultDeductedPaise || 0) + coveredPaise;
        group.totalSpentPaise = Number(group.totalSpentPaise || 0) + amountPaise;
        syncGlobalBalances({ group, poolWallet });

        await group.save({ session });
        await poolWallet.save({ session });
        await er.save({ session });

        responsePayload = {
          status: 200,
          body: {
            success: true,
            message: "Expense authorized",
            expenseRequest: er,
            expense,
          },
        };
        return;
      }

      await er.save({ session });
      responsePayload = {
        status: 200,
        body: { success: true, message: "Approval recorded", expenseRequest: er },
      };
      });
    } finally {
      session.endSession();
    }

    return res.status(responsePayload?.status || 200).json(responsePayload?.body);
  } catch (err) {
    const status = err?.statusCode || 400;
    return res.status(status).json({ success: false, message: err.message });
  }
};

exports.listExpenseRequests = async (req, res) => {
  try {
    const { groupId } = req.params;
    const { status } = req.query;

    const group = await Group.findById(groupId);
    if (!group) return res.status(404).json({ success: false, message: "Group not found" });

    await ensureMember(group, req.user._id);

    const q = { group: groupId };
    if (status) q.status = status;

    const requests = await ExpenseRequest.find(q)
      .sort({ createdAt: -1 })
      .populate("requestedBy", "firstName lastName emailId")
      .lean();

    return res.json({ success: true, requests });
  } catch (err) {
    const status = err?.statusCode || 400;
    return res.status(status).json({ success: false, message: err.message });
  }
};
