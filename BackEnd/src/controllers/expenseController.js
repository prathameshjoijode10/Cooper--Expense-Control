const Decimal = require('decimal.js');
const mongoose = require('mongoose');
const Expense = require('../models/expense');
const Group = require('../models/group');
const Wallet = require('../models/wallet');
const Transaction = require('../models/transaction');
const { GoogleGenerativeAI } = require('@google/generative-ai');
const { toPaise, fromPaiseNumber } = require('../utils/money');
const { syncGlobalBalances } = require('../utils/syncGlobalBalances');

function computeSplits({ method, amount, participants, inputSplits }) {
  const total = new Decimal(amount);
  const splits = [];
  if (method === 'equal') {
    const n = participants.length;
    const each = total.div(n);
    let running = new Decimal(0);
    for (let i = 0; i < n; i++) {
      let amt = each.toDecimalPlaces(2);
      running = running.plus(amt);
      // rounding adjustment: last or first gets correction
      if (i === 0) {
        const correction = total.minus(each.mul(n)).toDecimalPlaces(2);
        amt = amt.plus(correction);
      }
      splits.push({ user: participants[i], amount: amt.toNumber() });
    }
  } else if (method === 'exact') {
    // inputSplits: [{ user, amount }]
    let sum = new Decimal(0);
    for (const s of inputSplits) sum = sum.plus(new Decimal(s.amount));
    if (!sum.equals(total)) throw new Error('Split amounts must sum to total');
    for (const s of inputSplits) splits.push({ user: s.user, amount: Number(new Decimal(s.amount).toDecimalPlaces(2)) });
  } else if (method === 'percent') {
    // inputSplits: [{ user, percent }]
    let percentSum = new Decimal(0);
    for (const s of inputSplits) percentSum = percentSum.plus(new Decimal(s.percent));
    if (!percentSum.equals(new Decimal(100))) throw new Error('Percent splits must sum to 100');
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
  } else if (method === 'shares') {
    // inputSplits: [{ user, shares }]
    let shareSum = new Decimal(0);
    for (const s of inputSplits) shareSum = shareSum.plus(new Decimal(s.shares));
    if (shareSum.isZero()) throw new Error('Total shares must be > 0');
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
  } else {
    throw new Error('Unknown split method');
  }
  return splits;
}

function simplifyDebts(balances) {
  // balances: [{ user, balance }] where positive means they are owed, negative means they owe
  const creditors = balances.filter(b => b.balance > 0).map(b => ({ ...b }));
  const debtors = balances.filter(b => b.balance < 0).map(b => ({ ...b }));
  const settlements = [];

  // sort largest first
  creditors.sort((a, b) => b.balance - a.balance);
  debtors.sort((a, b) => a.balance - b.balance); // more negative first

  let i = 0, j = 0;
  while (i < creditors.length && j < debtors.length) {
    const credit = creditors[i];
    const debt = debtors[j];
    const pay = Math.min(credit.balance, -debt.balance);
    settlements.push({ from: debt.user, to: credit.user, amount: Number(new Decimal(pay).toDecimalPlaces(2)) });
    credit.balance -= pay;
    debt.balance += pay;
    if (credit.balance <= 1e-9) i++;
    if (debt.balance >= -1e-9) j++;
  }
  return settlements;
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

exports.getLockingFundBreakdown = async (req, res) => {
  try {
    const { groupId } = req.params;

    const group = await Group.findById(groupId).populate(
      'participants.user',
      'firstName lastName emailId',
    );
    if (!group) return res.status(404).json({ success: false, message: 'Group not found' });

    const isAdmin = group.admin.toString() === req.user._id.toString();
    const isParticipant = (group.participants || []).some(
      (p) => (p.user?._id || p.user).toString() === req.user._id.toString(),
    );
    if (!isAdmin && !isParticipant) {
      return res.status(403).json({ success: false, message: 'Forbidden: not a member of this group' });
    }

    const expenses = await Expense.find({ group: groupId, status: 'approved' });

    const byUser = new Map();
    for (const p of group.participants || []) {
      const u = p.user;
      const uid = (u?._id || u).toString();
      if (!p.deposited) continue; // only participants who actually contributed

      const contributed = new Decimal(p.depositAmount || 0).toDecimalPlaces(2);
      const displayName = `${u?.firstName || 'Member'} ${u?.lastName || ''}`.trim();
      byUser.set(uid, {
        user: u,
        displayName,
        contributed: contributed.toNumber(),
        used: 0,
        remaining: contributed.toNumber(),
        currency: p.depositCurrency || group.currency || 'INR',
      });
    }

    for (const exp of expenses) {
      const covered = new Decimal(exp.poolCoveredAmount || 0).toDecimalPlaces(2);
      if (covered.lte(0)) continue;

      const totalAmount = new Decimal(exp.amount || 0);
      if (totalAmount.lte(0)) continue;

      const coveredSplits = scaleSplitsToPortion({
        splits: exp.splits || [],
        totalAmount: totalAmount.toNumber(),
        portionAmount: covered.toNumber(),
      });

      for (const s of coveredSplits) {
        const uid = (s.user?._id || s.user).toString();
        const entry = byUser.get(uid);
        if (!entry) continue;
        entry.used = Number(new Decimal(entry.used).plus(new Decimal(s.amount || 0)).toDecimalPlaces(2));
      }
    }

    for (const entry of byUser.values()) {
      const remaining = Decimal.max(
        new Decimal(entry.contributed || 0).minus(new Decimal(entry.used || 0)),
        0,
      ).toDecimalPlaces(2);
      entry.remaining = remaining.toNumber();
    }

    const breakdown = Array.from(byUser.values()).sort((a, b) => {
      const an = `${a.user?.firstName || ''} ${a.user?.lastName || ''}`.trim();
      const bn = `${b.user?.firstName || ''} ${b.user?.lastName || ''}`.trim();
      return an.localeCompare(bn);
    });

    return res.json({ success: true, breakdown });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
};

exports.approveExpenseByAdmin = async (req, res) => {
  try {
    const { groupId, expenseId } = req.params;

    const session = await mongoose.startSession();
    let group;
    let expense;

    await session.withTransaction(async () => {
      group = await Group.findById(groupId).session(session);
      if (!group) {
        const err = new Error('Group not found');
        err.statusCode = 404;
        throw err;
      }

      const isAdmin = group.admin.toString() === req.user._id.toString();
      if (!isAdmin) {
        const err = new Error('Only group admin can approve expenses');
        err.statusCode = 403;
        throw err;
      }

      expense = await Expense.findOne({ _id: expenseId, group: groupId }).session(session);
      if (!expense) {
        const err = new Error('Expense not found');
        err.statusCode = 404;
        throw err;
      }
      if (expense.status !== 'pending') {
        const err = new Error(`Expense is ${expense.status}`);
        err.statusCode = 400;
        throw err;
      }

      const amountPaise = Number.isInteger(expense.amountPaise) && expense.amountPaise > 0
        ? expense.amountPaise
        : Number(toPaise(expense.amount) || 0);
      if (!Number.isInteger(amountPaise) || amountPaise <= 0) {
        const err = new Error('Invalid expense amount');
        err.statusCode = 400;
        throw err;
      }

      let poolWallet = null;
      if (group.poolWallet) {
        poolWallet = await Wallet.findById(group.poolWallet).session(session);
      }
      if (!poolWallet) {
        const err = new Error('Missing pool wallet');
        err.statusCode = 500;
        throw err;
      }

      const currentVaultPaise = Number.isInteger(poolWallet.balancePaise)
        ? poolWallet.balancePaise
        : Number(toPaise(poolWallet.balance) || 0);
      const coveredPaise = Math.min(amountPaise, Math.max(currentVaultPaise, 0));

      expense.status = 'approved';
      expense.approvedBy = req.user._id;
      expense.amountPaise = amountPaise;
      expense.poolCoveredAmountPaise = coveredPaise;
      expense.poolCoveredAmount = fromPaiseNumber(coveredPaise);
      expense.amount = fromPaiseNumber(amountPaise);
      await expense.save({ session });

      group.totalVaultDeductedPaise = Number(group.totalVaultDeductedPaise || 0) + coveredPaise;
      group.totalSpentPaise = Number(group.totalSpentPaise || 0) + amountPaise;

      syncGlobalBalances({ group, poolWallet });
      await group.save({ session });
      await poolWallet.save({ session });
    });

    session.endSession();

    return res.json({ success: true, message: 'Expense approved', expense, group });
  } catch (err) {
    const status = err?.statusCode || 500;
    return res.status(status).json({ success: false, message: err.message });
  }
};

exports.rejectExpenseByAdmin = async (req, res) => {
  try {
    const { groupId, expenseId } = req.params;

    const group = await Group.findById(groupId);
    if (!group) return res.status(404).json({ success: false, message: 'Group not found' });

    const isAdmin = group.admin.toString() === req.user._id.toString();
    if (!isAdmin) {
      return res.status(403).json({ success: false, message: 'Only group admin can reject expenses' });
    }

    const expense = await Expense.findOne({ _id: expenseId, group: groupId });
    if (!expense) return res.status(404).json({ success: false, message: 'Expense not found' });
    if (expense.status !== 'pending') {
      return res.status(400).json({ success: false, message: `Expense is ${expense.status}` });
    }

    expense.status = 'rejected';
    expense.approvedBy = req.user._id;
    expense.poolCoveredAmount = 0;
    await expense.save();

    return res.json({ success: true, message: 'Expense rejected', expense });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
};

exports.postExpense = async (req, res) => {
  try {
    const { groupId } = req.params;
    const { title, amount, currency, paidBy, splitMethod, splits: inputSplits } = req.body;

    const session = await mongoose.startSession();
    let expense;

    await session.withTransaction(async () => {
      const group = await Group.findById(groupId).session(session);
      if (!group) {
        const err = new Error('Group not found');
        err.statusCode = 404;
        throw err;
      }

      const isAdmin = group.admin.toString() === req.user._id.toString();

      // validate membership
      const isMember = (group.participants || []).some(
        (p) => (p.user?._id || p.user).toString() === req.user._id.toString(),
      );
      if (!isMember) {
        const err = new Error('Not a participant of this group');
        err.statusCode = 403;
        throw err;
      }

      // default paidBy to current user
      const paidUser = paidBy || req.user._id;
      const participantIds = (group.participants || []).map((p) => (p.user?._id || p.user));
      if (!participantIds.map((id) => id.toString()).includes(paidUser.toString())) {
        const err = new Error('Payer must be a participant of this group');
        err.statusCode = 400;
        throw err;
      }

      const amountPaise = toPaise(amount);
      if (!Number.isInteger(amountPaise) || amountPaise <= 0) {
        const err = new Error('Invalid amount');
        err.statusCode = 400;
        throw err;
      }
      const numericAmount = fromPaiseNumber(amountPaise);

      // If a member (not admin) adds an expense > 1000, image proof is required.
      if (!isAdmin && amountPaise > 1000 * 100) {
        const hasProof = Boolean(req.body?.bill?.fileUrl);
        if (!hasProof) {
          const err = new Error('Image proof is required for expenses over 1000');
          err.statusCode = 400;
          throw err;
        }
      }

      const computedSplits = computeSplits({
        method: splitMethod,
        amount: numericAmount,
        participants: participantIds,
        inputSplits: inputSplits,
      });

      let poolWallet = null;
      if (group.poolWallet) {
        poolWallet = await Wallet.findById(group.poolWallet).session(session);
      }

      let coveredPaise = 0;
      if (isAdmin) {
        const currentVaultPaise = poolWallet && Number.isInteger(poolWallet.balancePaise)
          ? poolWallet.balancePaise
          : Number(toPaise(poolWallet?.balance) || 0);
        coveredPaise = Math.min(amountPaise, Math.max(currentVaultPaise, 0));

        group.totalVaultDeductedPaise = Number(group.totalVaultDeductedPaise || 0) + coveredPaise;
        group.totalSpentPaise = Number(group.totalSpentPaise || 0) + amountPaise;
        syncGlobalBalances({ group, poolWallet });
        await group.save({ session });
        if (poolWallet) await poolWallet.save({ session });
      }

      expense = await Expense.create(
        [
          {
            group: group._id,
            title: typeof title === 'string' ? title.trim() : '',
            amount: numericAmount,
            amountPaise,
            poolCoveredAmount: fromPaiseNumber(coveredPaise),
            poolCoveredAmountPaise: coveredPaise,
            currency: currency || group.currency || 'INR',
            paidBy: paidUser,
            splitMethod,
            splits: computedSplits,
            bill: req.body.bill,
            status: isAdmin ? 'approved' : 'pending',
            approvedBy: isAdmin ? req.user._id : undefined,
          },
        ],
        { session },
      );
    });

    session.endSession();

    res.status(201).json({ success: true, expense: Array.isArray(expense) ? expense[0] : expense });
  } catch (err) {
    const status = err?.statusCode || 400;
    res.status(status).json({ success: false, message: err.message });
  }
};

exports.postExpenseWithProof = async (req, res) => {
  try {
    if (req.file && req.file.buffer) {
      const base64 = req.file.buffer.toString('base64');
      const mime = req.file.mimetype || 'image/jpeg';
      req.body.bill = {
        ...(req.body.bill || {}),
        fileUrl: `data:${mime};base64,${base64}`,
        source: 'manual',
      };
    }

    // Splits may be sent as JSON string via multipart
    if (typeof req.body.splits === 'string') {
      try {
        req.body.splits = JSON.parse(req.body.splits);
      } catch (_) {
        // leave as-is; postExpense will validate
      }
    }

    return exports.postExpense(req, res);
  } catch (err) {
    return res.status(400).json({ success: false, message: err.message });
  }
};

exports.getGroupExpenses = async (req, res) => {
  try {
    const { groupId } = req.params;
    const group = await Group.findById(groupId);
    if (!group) return res.status(404).json({ success: false, message: 'Group not found' });

    const isAdmin = group.admin.toString() === req.user._id.toString();
    const isParticipant = (group.participants || []).some(
      (p) => (p.user?._id || p.user).toString() === req.user._id.toString(),
    );
    if (!isAdmin && !isParticipant) {
      return res.status(403).json({ success: false, message: 'Forbidden: not a member of this group' });
    }

    const query = isAdmin ? { group: groupId } : { group: groupId, status: 'approved' };
    const expenses = await Expense.find(query)
      .populate('paidBy', 'firstName lastName emailId')
      .sort({ createdAt: -1 });
    res.json({ success: true, expenses });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

exports.getGroupBalances = async (req, res) => {
  try {
    const { groupId } = req.params;
    const group = await Group.findById(groupId).populate('participants.user', 'firstName lastName emailId');
    if (!group) return res.status(404).json({ success: false, message: 'Group not found' });

    const expenses = await Expense.find({ group: groupId });

    const computeOutOfPocketSplits = ({ splits, totalAmount, outOfPocketAmount }) => {
      const total = new Decimal(totalAmount || 0);
      const oop = new Decimal(outOfPocketAmount || 0);
      if (oop.lte(0) || total.lte(0)) return [];

      const scaled = [];
      let running = new Decimal(0);
      for (let i = 0; i < splits.length; i++) {
        const s = splits[i];
        const ratio = new Decimal(s.amount || 0).div(total);
        let amt = oop.mul(ratio).toDecimalPlaces(2);
        running = running.plus(amt);
        if (i === 0) {
          const correction = oop.minus(running).toDecimalPlaces(2);
          amt = amt.plus(correction);
          running = running.plus(correction);
        }
        scaled.push({ user: s.user, amount: amt.toNumber() });
      }
      return scaled;
    };

    // init balances
    const balancesMap = new Map();
    for (const p of group.participants) {
      const uid = (p.user?._id || p.user).toString();
      balancesMap.set(uid, { user: p.user, balance: 0 });
    }
    try {
      console.log('[Balances] group', groupId, 'participants', Array.from(balancesMap.keys()));
      console.log('[Balances] expenses count', expenses.length);
    } catch (_) {}

    for (const exp of expenses) {
      if (exp.status !== 'approved') continue;

      const paidBy = exp.paidBy.toString();
      const totalAmount = new Decimal(exp.amount || 0);
      const covered = new Decimal(exp.poolCoveredAmount || 0);
      const outOfPocket = Decimal.max(totalAmount.minus(covered), 0).toDecimalPlaces(2);

      if (outOfPocket.lte(0)) {
        continue;
      }

      // credit only the out-of-pocket amount
      const bPaid = balancesMap.get(paidBy);
      if (bPaid) {
        bPaid.balance += outOfPocket.toNumber();
      } else {
        try { console.warn('[Balances] paidBy not found in participants', paidBy); } catch (_) {}
      }

      const oopSplits = computeOutOfPocketSplits({
        splits: exp.splits || [],
        totalAmount: totalAmount.toNumber(),
        outOfPocketAmount: outOfPocket.toNumber(),
      });

      // debit owed per split (scaled to out-of-pocket portion)
      for (const s of oopSplits) {
        const key = s.user.toString();
        const b = balancesMap.get(key);
        if (b) {
          b.balance -= Number(new Decimal(s.amount).toDecimalPlaces(2));
        } else {
          try { console.warn('[Balances] split user not found in participants', key); } catch (_) {}
        }
      }
    }

    // Apply penalty transactions (stagnant debt fees)
    const penalties = await Transaction.find({
      group: groupId,
      module: 'penalty',
      status: 'success',
    }).lean();

    for (const tx of penalties) {
      const debtorId = tx?.metadata?.debtorId;
      const perUser = tx?.metadata?.perUser;

      if (debtorId) {
        const debtor = balancesMap.get(String(debtorId));
        if (debtor) {
          debtor.balance -= Number(new Decimal(tx.amount || 0).toDecimalPlaces(2));
        }
      }

      if (Array.isArray(perUser)) {
        for (const p of perUser) {
          const b = balancesMap.get(String(p.userId));
          if (!b) continue;
          b.balance += Number(new Decimal(p.amount || 0).toDecimalPlaces(2));
        }
      }
    }

    const balances = Array.from(balancesMap.values()).map(b => ({ user: b.user, balance: Number(new Decimal(b.balance).toDecimalPlaces(2)) }));
    try { console.log('[Balances] result', balances); } catch (_) {}
    const settlements = simplifyDebts(balances);

    res.json({ success: true, balances, settlements });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

exports.analyzeReceipt = async (req, res) => {
  try {
    const { groupId } = req.params;
    const group = await Group.findById(groupId);
    if (!group) return res.status(404).json({ success: false, message: 'Group not found' });

    const isMember = group.participants.some(p => (p.user?._id || p.user).toString() === req.user._id.toString());
    if (!isMember) return res.status(403).json({ success: false, message: 'Not a participant of this group' });

    if (!req.file || !req.file.buffer) {
      return res.status(400).json({ success: false, message: 'No image provided' });
    }

    const apiKey = process.env.GEMINI_API_KEY;
    if (!apiKey) return res.status(500).json({ success: false, message: 'Missing GEMINI_API_KEY' });

    const genAI = new GoogleGenerativeAI(apiKey);
    const model = genAI.getGenerativeModel({ model: 'gemini-flash-latest' });

    const base64Image = req.file.buffer.toString('base64');
    const prompt = [
      { text: 'You are an OCR and receipt parser. Extract structured data in strict JSON ONLY. No markdown, no backticks.' },
      { text: 'Return keys: merchantName (string), amount (number), date (string ISO preferred), category (string), items (string[] optional).' },
      { text: 'Infer category (Food, Travel, Utilities, etc.). Use numeric amount. Ensure valid JSON.' },
    ];

    const imagePart = {
      inlineData: {
        data: base64Image,
        mimeType: req.file.mimetype || 'image/png',
      },
    };

    const result = await model.generateContent([...prompt, imagePart]);
    const text = result?.response?.text?.() || result?.response?.candidates?.[0]?.content?.parts?.[0]?.text || '';

    // Clean output: strip code fences/backticks and leading 'json'
    const cleaned = text
      .replace(/```json/gi, '')
      .replace(/```/g, '')
      .trim();
    // Extract JSON block
    const firstBrace = cleaned.indexOf('{');
    const lastBrace = cleaned.lastIndexOf('}');
    const jsonSlice = firstBrace >= 0 && lastBrace > firstBrace ? cleaned.slice(firstBrace, lastBrace + 1) : cleaned;

    let data;
    try {
      data = JSON.parse(jsonSlice);
    } catch (e) {
      return res.status(500).json({ success: false, message: 'Failed to parse AI output', raw: cleaned });
    }

    // Basic normalization
    if (typeof data.amount === 'string') {
      const num = Number(data.amount.replace(/[^0-9.]/g, ''));
      data.amount = isNaN(num) ? 0 : num;
    }

    res.json({ success: true, data });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};
