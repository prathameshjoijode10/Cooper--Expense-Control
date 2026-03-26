const express = require("express");
const crypto = require("crypto");
const Razorpay = require("razorpay");
const { userAuth } = require("../middleware/adminAuth");
const Group = require("../models/group");
const User = require("../models/user");
const Wallet = require("../models/wallet");
const Expense = require("../models/expense");
const SettlementRecord = require("../models/settlement");
const Pool = require("../models/pool");
const Milestone = require("../models/milestone");
const mongoose = require("mongoose");

const { toPaise, fromPaiseNumber } = require("../utils/money");
const { applyDeposit, syncGlobalBalances } = require("../utils/syncGlobalBalances");

const groupsRouter = express.Router();
// Debug logging to verify requests reach this router
groupsRouter.use((req, _res, next) => {
  console.log(`[GroupsRouter] ${req.method} ${req.originalUrl}`);
  next();
});
const expenseController = require("../controllers/expenseController");
const expenseRequestController = require("../controllers/expenseRequestController");
const groupFinalizeController = require("../controllers/groupFinalizeController");
const { upload } = require("../utils/upload");

// 1. Create a new event/group
groupsRouter.post("/", userAuth, async (req, res) => {
  try {
    const { name, description, depositAmountPerPerson, currency } = req.body;

    if (!name || !depositAmountPerPerson) {
      return res.status(400).json({
        success: false,
        message: "'name' and 'depositAmountPerPerson' are required",
      });
    }

    if (
      typeof depositAmountPerPerson !== "number" ||
      depositAmountPerPerson <= 0
    ) {
      return res.status(400).json({
        success: false,
        message: "'depositAmountPerPerson' must be a positive number",
      });
    }

    const groupFinternetId = `POOL_${crypto.randomBytes(6).toString("hex")}`;

    // Include group leader's (admin) locking amount in the fund for clear tracking.
    const adminDepositPaise = toPaise(depositAmountPerPerson);
    if (!Number.isInteger(adminDepositPaise) || adminDepositPaise <= 0) {
      return res.status(400).json({
        success: false,
        message: "Invalid depositAmountPerPerson",
      });
    }
    const adminDepositRupees = fromPaiseNumber(adminDepositPaise);

    const session = await mongoose.startSession();
    let group;
    await session.withTransaction(async () => {
      // Create pool wallet record (internal) and link to group
      const poolWallet = await Wallet.create(
        [
          {
            type: "pool",
            finternetWalletId: groupFinternetId,
            currency: currency || "INR",
            balance: adminDepositRupees,
            balancePaise: adminDepositPaise,
            status: "active",
          },
        ],
        { session },
      );

      group = await Group.create(
        [
          {
            name,
            description,
            admin: req.user._id,
            depositAmountPerPerson: adminDepositRupees,
            currency: currency || "INR",
            finternetWalletId: groupFinternetId,
            poolWallet: poolWallet[0]._id,
            paymentStatus: "AWAITING_CONTRIBUTIONS",
            milestones: [],
            distributions: [],
            participants: [
              {
                user: req.user._id,
                role: "admin",
                deposited: true,
                depositAmount: adminDepositRupees,
                depositedAmountPaise: adminDepositPaise,
                depositCurrency: currency || "INR",
              },
            ],
            status: "open",
            totalDepositedPaise: 0,
            totalVaultDeductedPaise: 0,
            totalSpentPaise: 0,
            totals: { deposited: 0, spent: 0, remaining: 0 },
          },
        ],
        { session },
      );

      applyDeposit({ group: group[0], userId: req.user._id, amountPaise: adminDepositPaise });
      syncGlobalBalances({ group: group[0], poolWallet: poolWallet[0] });

      await poolWallet[0].save({ session });
      await group[0].save({ session });

      // Create associated pool
      const pool = await Pool.create(
        [
          {
            group: group[0]._id,
            totalAmount: adminDepositRupees,
            currency: currency || "INR",
            status: "ACTIVE",
            settlementDestination: groupFinternetId,
          },
        ],
        { session },
      );

      group[0].poolId = pool[0]._id;
      await group[0].save({ session });

      // Link group to creator's user record
      await User.findByIdAndUpdate(
        req.user._id,
        { $addToSet: { groups: group[0]._id } },
        { session },
      );
    });

    session.endSession();
    return res.status(201).json({
      success: true,
      message: "Group created",
      group: group?.[0] || group,
    });
  } catch (err) {
    return res.status(500).json({
      success: false,
      message: err.message,
    });
  }
});

// Create Finternet Payment Intent for Group Pool
groupsRouter.post(
  "/:groupId/create-payment-intent",
  userAuth,
  async (req, res) => {
    try {
      const { groupId } = req.params;

      const group = await Group.findById(groupId);
      if (!group) {
        return res
          .status(404)
          .json({ success: false, message: "Group not found" });
      }

      const keyId = process.env.RAZORPAY_KEY_ID;
      const keySecret = process.env.RAZORPAY_KEY_SECRET;
      if (!keyId || !keySecret) {
        return res.status(500).json({
          success: false,
          message: "Missing Razorpay keys (RAZORPAY_KEY_ID/RAZORPAY_KEY_SECRET)",
        });
      }

      const cleanKeyId = String(keyId).trim();
      const cleanKeySecret = String(keySecret).trim();
      if (!cleanKeyId || !cleanKeySecret) {
        return res.status(500).json({
          success: false,
          message:
            "Invalid Razorpay keys (empty after trimming). Check BackEnd/.env",
        });
      }

      const memberCount = (group.participants || []).length || 1;
      const derivedTotal = Number(group.depositAmountPerPerson || 0) * memberCount;
      const finalAmount = derivedTotal;

      if (!Number.isFinite(finalAmount) || finalAmount <= 0) {
        return res.status(400).json({
          success: false,
          message: "Invalid group pool amount",
        });
      }

      const currency = group.currency === "INR" ? "INR" : "INR";
      const amountPaise = Math.round(finalAmount * 100);

      const razorpay = new Razorpay({
        key_id: cleanKeyId,
        key_secret: cleanKeySecret,
      });
      const receipt = `grp_${groupId}_${Date.now()}`;
      const order = await razorpay.orders.create({
        amount: amountPaise,
        currency,
        receipt,
        notes: {
          groupId: groupId,
        },
      });

      group.razorpayOrderId = order.id;
      group.paymentStatus = "AWAITING_CONTRIBUTIONS";
      group.poolAmount = finalAmount;
      await group.save();

      return res.status(201).json({
        success: true,
        message: "Razorpay order created",
        orderId: order.id,
        amount: finalAmount,
        amountPaise,
        currency,
        keyId: cleanKeyId,
      });
    } catch (err) {
      const statusCode = err?.statusCode || err?.response?.status || 500;
      const details =
        err?.error?.description ||
        err?.error?.reason ||
        err?.message ||
        "Razorpay order creation failed";
      const code = err?.error?.code || err?.code;

      res.status(statusCode).json({
        success: false,
        message: "Failed to create Razorpay order",
        details,
        code,
      });
    }
  },
);

// Verify Razorpay payment (client calls after checkout success)
groupsRouter.post("/:groupId/verify-payment", userAuth, async (req, res) => {
  try {
    const { groupId } = req.params;
    const { razorpay_order_id, razorpay_payment_id, razorpay_signature } = req.body;

    const group = await Group.findById(groupId);
    if (!group) {
      return res
        .status(404)
        .json({ success: false, message: "Group not found" });
    }

    if (!razorpay_order_id || !razorpay_payment_id || !razorpay_signature) {
      return res.status(400).json({
        success: false,
        message: "Missing Razorpay verification fields",
      });
    }

    const keySecret = process.env.RAZORPAY_KEY_SECRET;
    if (!keySecret) {
      return res.status(500).json({
        success: false,
        message: "Missing RAZORPAY_KEY_SECRET",
      });
    }

    if (group.razorpayOrderId && group.razorpayOrderId !== razorpay_order_id) {
      return res.status(400).json({
        success: false,
        message: "OrderId mismatch for this group",
      });
    }

    const payload = `${razorpay_order_id}|${razorpay_payment_id}`;
    const expected = crypto
      .createHmac("sha256", keySecret)
      .update(payload)
      .digest("hex");

    if (expected !== razorpay_signature) {
      return res.status(400).json({
        success: false,
        message: "Invalid payment signature",
      });
    }

    // Mark pool funded
    group.razorpayOrderId = razorpay_order_id;
    group.razorpayPaymentId = razorpay_payment_id;
    group.razorpaySignature = razorpay_signature;
    group.paymentStatus = "FUNDED";

    // Ensure committed shares reflect depositAmountPerPerson
    const perPerson = Number(group.depositAmountPerPerson || 0);
    group.participants = (group.participants || []).map((p) => {
      const base = typeof p?.toObject === "function" ? p.toObject() : p;
      const copy = { ...base };
      copy.depositAmount = perPerson;
      copy.depositCurrency = group.currency || "INR";
      copy.deposited = true;
      return copy;
    });

    // Update poolAmount to match current membership
    group.poolAmount = Number((perPerson * (group.participants || []).length).toFixed(2));

    // Update group totals + pool wallet balance (treat wallet as the shared pool)
    group.totals.deposited = group.poolAmount;
    group.totals.spent = group.totals.spent || 0;
    group.totals.remaining = Number(
      (group.poolAmount - Number(group.totals.spent || 0)).toFixed(2),
    );

    if (group.poolWallet) {
      const wallet = await Wallet.findById(group.poolWallet);
      if (wallet) {
        wallet.balance = group.totals.remaining;
        wallet.currency = group.currency || "INR";
        wallet.status = "active";
        await wallet.save();
      }
    }
    await group.save();

    return res.json({
      success: true,
      message: "Payment verified. Pool funded.",
      group,
    });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
});

// Mock payment: mark pool as funded via UPI (fake flow)
groupsRouter.post("/:groupId/mock-upi-paid", userAuth, async (req, res) => {
  try {
    const { groupId } = req.params;

    const group = await Group.findById(groupId);
    if (!group) {
      return res
        .status(404)
        .json({ success: false, message: "Group not found" });
    }

    // validate membership
    const isMember = (group.participants || []).some(
      (p) => (p.user?._id || p.user).toString() === req.user._id.toString(),
    );
    if (!isMember) {
      return res
        .status(403)
        .json({ success: false, message: "Not a participant of this group" });
    }

    const perPerson = Number(group.depositAmountPerPerson || 0);
    const memberCount = (group.participants || []).length || 1;
    const poolAmount = Number((perPerson * memberCount).toFixed(2));
    if (!Number.isFinite(poolAmount) || poolAmount <= 0) {
      return res
        .status(400)
        .json({ success: false, message: "Invalid group pool amount" });
    }

    group.paymentStatus = "FUNDED";
    if (group.status === "open") group.status = "active";

    group.participants = (group.participants || []).map((p) => {
      const base = typeof p?.toObject === "function" ? p.toObject() : p;
      return {
        ...base,
        depositAmount: perPerson,
        depositCurrency: group.currency || "INR",
        deposited: true,
      };
    });

    group.poolAmount = poolAmount;
    group.totals.deposited = poolAmount;
    group.totals.spent = group.totals.spent || 0;
    group.totals.remaining = Number(
      (poolAmount - Number(group.totals.spent || 0)).toFixed(2),
    );

    if (group.poolWallet) {
      const wallet = await Wallet.findById(group.poolWallet);
      if (wallet) {
        wallet.balance = group.totals.remaining;
        wallet.currency = group.currency || "INR";
        wallet.status = "active";
        await wallet.save();
      }
    }

    await group.save();

    const mockTxnId = `upi_mock_${groupId}_${Date.now()}`;

    return res.json({
      success: true,
      message: "Marked as paid via UPI (mock)",
      mockTxnId,
      group,
    });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
});

// --- Expense Governance (Multi-sig / Veto Rule) ---
// Create an expense request. Low-value requests create an Expense immediately.
groupsRouter.post(
  "/:groupId/expense-requests/initiate",
  userAuth,
  expenseRequestController.initiateExpense,
);

// Approve a pending expense request. When majority reached, it becomes AUTHORIZED and creates an Expense.
groupsRouter.post(
  "/:groupId/expense-requests/:expenseRequestId/approve",
  userAuth,
  expenseRequestController.approveExpense,
);

// List requests (optionally filter by status)
groupsRouter.get(
  "/:groupId/expense-requests",
  userAuth,
  expenseRequestController.listExpenseRequests,
);

// --- Group Finalization (Buffer refund calculation) ---
groupsRouter.post(
  "/:groupId/finalize",
  userAuth,
  groupFinalizeController.finalizeGroup,
);

// Register user contribution to shared pool
groupsRouter.post("/:groupId/contribute", userAuth, async (req, res) => {
  try {
    const { groupId } = req.params;
    const { contributionAmount } = req.body;

    const group = await Group.findById(groupId);
    if (!group) {
      return res
        .status(404)
        .json({ success: false, message: "Group not found" });
    }

    if (!group.finternetIntentId) {
      return res.status(400).json({
        success: false,
        message: "Payment intent not created yet. Admin must create it first.",
      });
    }

    // Find or create participant entry
    let participant = group.participants.find(
      (p) => p.user.toString() === req.user._id.toString(),
    );

    if (!participant) {
      // If user not in group yet, add them
      group.participants.push({
        user: req.user._id,
        role: "member",
        depositAmount: contributionAmount,
        depositCurrency: group.currency,
        deposited: false,
      });
    } else {
      // Update contribution amount
      participant.depositAmount = contributionAmount;
      participant.depositCurrency = group.currency;
    }

    await group.save();

    // Add to user's groups if not already there
    await User.findByIdAndUpdate(req.user._id, {
      $addToSet: { groups: groupId },
    });

    console.log("[Groups] User registered contribution:", {
      userId: req.user._id,
      groupId: groupId,
      amount: contributionAmount,
    });

    res.status(200).json({
      success: true,
      message:
        "Contribution registered. Share payment URL with all participants.",
      paymentUrl: `https://api.fmm.finternetlab.io/payment/${group.finternetIntentId}`,
      yourAmount: contributionAmount,
      totalPoolTarget: group.poolAmount,
      currentContributions: group.participants.reduce(
        (sum, p) => sum + (p.depositAmount || 0),
        0,
      ),
    });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// Verify pool is fully funded
groupsRouter.post("/:groupId/verify-pool", userAuth, async (req, res) => {
  try {
    const { groupId } = req.params;
    const group = await Group.findById(groupId);

    if (!group) {
      return res
        .status(404)
        .json({ success: false, message: "Group not found" });
    }

    if (!group.finternetIntentId) {
      return res.status(400).json({
        success: false,
        message: "No payment intent created",
      });
    }

    // Check intent status via Finternet API
    const checkResponse = await fetch(
      `https://api.fmm.finternetlab.io/api/v1/payment-intents/${group.finternetIntentId}`,
      {
        headers: {
          "X-API-Key": process.env.FINTERNET_API_KEY,
        },
      },
    );

    const intentStatus = await checkResponse.json();

    if (!checkResponse.ok) {
      return res.status(400).json({
        success: false,
        message: "Failed to check payment intent status",
        error: intentStatus,
      });
    }

    const totalReceived = parseFloat(intentStatus.data.amount);
    const expectedTotal = group.poolAmount;

    if (
      totalReceived >= expectedTotal &&
      (intentStatus.data.status === "SUCCEEDED" ||
        intentStatus.data.status === "PROCESSING")
    ) {
      group.paymentStatus = "FUNDED";
      group.participants.forEach((p) => {
        p.deposited = true;
      });
      await group.save();

      return res.status(200).json({
        success: true,
        message: "✅ Pool fully funded!",
        totalAmount: totalReceived,
        status: "FUNDED",
        intentStatus: intentStatus.data.status,
      });
    }

    res.status(200).json({
      success: true,
      message: "Pool verification",
      totalReceived,
      expectedTotal,
      pendingAmount: expectedTotal - totalReceived,
      status: intentStatus.data.status,
      percentageFunded: ((totalReceived / expectedTotal) * 100).toFixed(2),
    });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// Release funds from milestone
groupsRouter.post("/:groupId/release-milestone", userAuth, async (req, res) => {
  try {
    const { groupId } = req.params;
    const { milestoneId, milestoneIndex } = req.body;

    const group = await Group.findById(groupId);
    if (!group) {
      return res
        .status(404)
        .json({ success: false, message: "Group not found" });
    }

    // Only admin can release
    if (group.admin.toString() !== req.user._id.toString()) {
      return res.status(403).json({
        success: false,
        message: "Only admin can release milestone funds",
      });
    }

    const milestone = group.milestones.find(
      (m) => m.finternetMilestoneId === milestoneId,
    );

    if (!milestone) {
      return res.status(404).json({
        success: false,
        message: "Milestone not found",
      });
    }

    if (milestone.status !== "PENDING") {
      return res.status(400).json({
        success: false,
        message: `Milestone already ${milestone.status.toLowerCase()}`,
      });
    }

    // Call Finternet API to complete milestone
    const completeResponse = await fetch(
      `https://api.fmm.finternetlab.io/api/v1/payment-intents/${group.finternetIntentId}/escrow/milestones/${milestoneId}/complete`,
      {
        method: "POST",
        headers: {
          "X-API-Key": process.env.FINTERNET_API_KEY,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          completedBy: req.user.walletAddress || req.user._id.toString(),
          completionProof: `Milestone ${milestoneIndex} completed for group ${groupId}`,
          completionProofURI: `https://your-app.com/groups/${groupId}/milestone/${milestoneIndex}`,
        }),
      },
    );

    const result = await completeResponse.json();

    if (!completeResponse.ok) {
      return res.status(400).json({
        success: false,
        message: "Failed to release milestone funds",
        error: result,
      });
    }

    // Update milestone status
    milestone.status = "RELEASED";
    milestone.releasedAmount = milestone.amount;
    milestone.releasedAt = new Date();
    milestone.completedBy = req.user._id;

    // Distribute released amount equally among all participants
    const amountPerUser = milestone.amount / group.participants.length;

    const newDistributions = group.participants.map((p) => ({
      user: p.user,
      milestoneIndex: milestone.index,
      amount: amountPerUser,
      status: "RELEASED",
      releasedAt: new Date(),
    }));

    group.distributions.push(...newDistributions);
    await group.save();

    console.log("[Finternet] Milestone released:", {
      groupId: groupId,
      milestoneIndex: milestoneIndex,
      totalReleased: milestone.amount,
      perUserAmount: amountPerUser,
      participants: group.participants.length,
    });

    res.status(200).json({
      success: true,
      message: `Released ${milestone.amount} from milestone ${milestoneIndex}`,
      milestone: {
        index: milestone.index,
        totalReleased: milestone.amount,
        perUserAmount: amountPerUser,
        releasedAt: milestone.releasedAt,
      },
      distributions: newDistributions,
    });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// 2. Get groups for current user (created or joined)
groupsRouter.get("/my", userAuth, async (req, res) => {
  try {
    const userId = req.user._id;
    const groups = await Group.find({
      $or: [{ admin: userId }, { "participants.user": userId }],
    })
      .sort({ updatedAt: -1 })
      .lean();

    res.json({ success: true, groups });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// User summary across all joined/created groups
groupsRouter.get("/summary/my", userAuth, async (req, res) => {
  try {
    const userId = req.user._id.toString();
    const groups = await Group.find({
      $or: [{ admin: userId }, { "participants.user": userId }],
    }).select({ _id: 1, name: 1, currency: 1 });

    let totalNetPaise = 0;
    let youAreOwedPaise = 0;
    let youOwePaise = 0;
    let monthlySpendingPaise = 0;
    let yearlyTotalPaise = 0;
    const recent = [];

    const now = new Date();
    const thisMonth = now.getMonth();
    const thisYear = now.getFullYear();

    const scaleSplitsToPortionPaise = ({ splits, totalAmountPaise, portionAmountPaise }) => {
      const totalPaise = Number(totalAmountPaise || 0);
      const portionPaise = Number(portionAmountPaise || 0);
      if (!Array.isArray(splits) || splits.length === 0) return [];
      if (!Number.isInteger(totalPaise) || totalPaise <= 0) return [];
      if (!Number.isInteger(portionPaise) || portionPaise <= 0) return [];

      const calc = splits
        .map((s) => {
          const splitUserId = (s.user?._id || s.user)?.toString?.() || "";
          const splitPaise = toPaise(s.amount);
          if (!splitUserId || !Number.isInteger(splitPaise) || splitPaise <= 0) {
            return { userId: splitUserId, amountPaise: 0, rem: 0 };
          }
          const numerator = portionPaise * splitPaise;
          const base = Math.floor(numerator / totalPaise);
          const rem = numerator % totalPaise;
          return { userId: splitUserId, amountPaise: base, rem };
        })
        .filter((x) => x.userId);

      let allocated = calc.reduce((acc, x) => acc + (x.amountPaise || 0), 0);
      let leftover = portionPaise - allocated;
      if (leftover < 0) leftover = 0;

      calc.sort((a, b) => {
        if (b.rem !== a.rem) return b.rem - a.rem;
        return a.userId.localeCompare(b.userId);
      });

      for (let i = 0; i < calc.length && leftover > 0; i += 1) {
        calc[i].amountPaise += 1;
        leftover -= 1;
      }

      return calc;
    };

    for (const g of groups) {
      const expenses = await Expense.find({ group: g._id }).select({
        title: 1,
        amount: 1,
        amountPaise: 1,
        currency: 1,
        paidBy: 1,
        splits: 1,
        poolCoveredAmount: 1,
        poolCoveredAmountPaise: 1,
        createdAt: 1,
      });
      for (const exp of expenses) {
        const amountPaise = Number.isInteger(exp.amountPaise)
          ? exp.amountPaise
          : toPaise(exp.amount);
        const coveredPaise = Number.isInteger(exp.poolCoveredAmountPaise)
          ? exp.poolCoveredAmountPaise
          : toPaise(exp.poolCoveredAmount || 0);

        const outOfPocketPaise = Math.max(amountPaise - coveredPaise, 0);
        const isPaidByUser = exp.paidBy?.toString?.() === userId;

        const scaledSplits = scaleSplitsToPortionPaise({
          splits: exp.splits || [],
          totalAmountPaise: amountPaise,
          portionAmountPaise: outOfPocketPaise,
        });
        const userOutOfPocketSharePaise = scaledSplits.find((s) => s.userId === userId)?.amountPaise || 0;

        // net balance effect: only out-of-pocket portion counts
        if (isPaidByUser && outOfPocketPaise > 0) totalNetPaise += outOfPocketPaise;
        if (userOutOfPocketSharePaise > 0) totalNetPaise -= userOutOfPocketSharePaise;

        // monthly/yearly spending (based on user's out-of-pocket share)
        if (userOutOfPocketSharePaise > 0) {
          const d = new Date(exp.createdAt);
          if (d.getFullYear() === thisYear) {
            yearlyTotalPaise += userOutOfPocketSharePaise;
            if (d.getMonth() === thisMonth) monthlySpendingPaise += userOutOfPocketSharePaise;
          }
          // recent list
          recent.push({
            groupName: g.name,
            expenseTitle: exp.title || "Expense",
            amount: fromPaiseNumber(userOutOfPocketSharePaise),
            currency: exp.currency || g.currency || "INR",
            date: d,
          });
        }
      }
    }

    if (totalNetPaise > 0) youAreOwedPaise = totalNetPaise;
    else youOwePaise = Math.abs(totalNetPaise);

    // Sort recent by date desc and limit to 5
    recent.sort((a, b) => b.date - a.date);
    const topRecent = recent.slice(0, 5);

    return res.json({
      success: true,
      totalBalance: fromPaiseNumber(totalNetPaise),
      youAreOwed: fromPaiseNumber(youAreOwedPaise),
      youOwe: fromPaiseNumber(youOwePaise),
      monthlySpending: fromPaiseNumber(monthlySpendingPaise),
      yearlyTotal: fromPaiseNumber(yearlyTotalPaise),
      recent: topRecent,
    });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
});

// 3. Join a group by ID (from invite link)
// Preview join requirements (locking amount) without being a member.
groupsRouter.post("/join/preview", userAuth, async (req, res) => {
  try {
    const { groupId } = req.body;
    if (!groupId) {
      return res
        .status(400)
        .json({ success: false, message: "groupId is required" });
    }

    const group = await Group.findById(groupId).populate(
      "admin",
      "firstName lastName emailId",
    );
    if (!group) {
      return res
        .status(404)
        .json({ success: false, message: "Group not found" });
    }

    return res.json({
      success: true,
      group: {
        _id: group._id,
        name: group.name,
        currency: group.currency || "INR",
        depositAmountPerPerson: Number(group.depositAmountPerPerson || 0),
        admin: group.admin,
      },
    });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
});

groupsRouter.post("/join", userAuth, async (req, res) => {
  try {
    const { groupId, mockUpiPaid } = req.body;
    if (!groupId) {
      return res
        .status(400)
        .json({ success: false, message: "groupId is required" });
    }
    const session = await mongoose.startSession();
    let group;

    await session.withTransaction(async () => {
      group = await Group.findById(groupId).session(session);
      if (!group) {
        const err = new Error("Group not found");
        err.statusCode = 404;
        throw err;
      }

      const alreadyMember = (group.participants || []).some(
        (p) => p.user.toString() === req.user._id.toString(),
      );

      if (!alreadyMember) {
        // Enforce the locking payment at join time (fake UPI flow)
        if (!mockUpiPaid) {
          const err = new Error("Locking amount payment required to join");
          err.statusCode = 402;
          err.required = {
            amount: Number(group.depositAmountPerPerson || 0),
            currency: group.currency || "INR",
          };
          throw err;
        }

        const perPersonPaise = toPaise(group.depositAmountPerPerson);
        if (!Number.isInteger(perPersonPaise) || perPersonPaise <= 0) {
          const err = new Error("Invalid locking amount");
          err.statusCode = 400;
          throw err;
        }
        const perPersonRupees = fromPaiseNumber(perPersonPaise);

        group.participants.push({
          user: req.user._id,
          role: "member",
          deposited: true,
          depositAmount: perPersonRupees,
          depositedAmountPaise: perPersonPaise,
          depositCurrency: group.currency || "INR",
        });

        applyDeposit({ group, userId: req.user._id, amountPaise: perPersonPaise });

        if (group.status === "open") group.status = "active";

        let poolWallet = null;
        if (group.poolWallet) {
          poolWallet = await Wallet.findById(group.poolWallet).session(session);
        }
        syncGlobalBalances({ group, poolWallet });
        await group.save({ session });
        if (poolWallet) await poolWallet.save({ session });

        // Link group to the joining user's record
        await User.findByIdAndUpdate(
          req.user._id,
          { $addToSet: { groups: group._id } },
          { session },
        );
      }
    });

    session.endSession();

    res.json({ success: true, group });
  } catch (err) {
    if (err?.statusCode === 402) {
      return res.status(402).json({
        success: false,
        message: err.message,
        required: err.required,
      });
    }
    const status = err?.statusCode || 500;
    res.status(status).json({ success: false, message: err.message });
  }
});

// Mock extra payment beyond locking fund
groupsRouter.post("/:groupId/mock-upi-topup", userAuth, async (req, res) => {
  try {
    const { groupId } = req.params;
    const { amount } = req.body;

    const topupPaise = toPaise(amount);
    if (!Number.isInteger(topupPaise) || topupPaise <= 0) {
      return res
        .status(400)
        .json({ success: false, message: "Invalid topup amount" });
    }
    const topupRupees = fromPaiseNumber(topupPaise);

    const session = await mongoose.startSession();
    let group;
    await session.withTransaction(async () => {
      group = await Group.findById(groupId).session(session);
      if (!group) {
        const err = new Error("Group not found");
        err.statusCode = 404;
        throw err;
      }

      const isMember = (group.participants || []).some(
        (p) => (p.user?._id || p.user).toString() === req.user._id.toString(),
      );
      if (!isMember) {
        const err = new Error("Not a participant of this group");
        err.statusCode = 403;
        throw err;
      }

      // Attribute the topup to the paying participant (for refunds)
      const participant = (group.participants || []).find(
        (p) => (p.user?._id || p.user).toString() === req.user._id.toString(),
      );
      if (participant) {
        const prevPaise = Number.isInteger(participant.depositedAmountPaise)
          ? participant.depositedAmountPaise
          : Number(toPaise(participant.depositAmount) || 0);

        participant.deposited = true;
        participant.depositedAmountPaise = prevPaise + topupPaise;
        participant.depositAmount = fromPaiseNumber(participant.depositedAmountPaise);
        participant.depositCurrency = group.currency || participant.depositCurrency || "INR";
      }

      applyDeposit({ group, userId: req.user._id, amountPaise: topupPaise });

      let poolWallet = null;
      if (group.poolWallet) {
        poolWallet = await Wallet.findById(group.poolWallet).session(session);
      }
      syncGlobalBalances({ group, poolWallet });
      await group.save({ session });
      if (poolWallet) await poolWallet.save({ session });
    });

    session.endSession();

    const mockTxnId = `upi_topup_${groupId}_${Date.now()}`;
    return res.json({
      success: true,
      message: "Topup recorded (mock)",
      mockTxnId,
      amount: topupRupees,
      group,
    });
  } catch (err) {
    const status = err?.statusCode || 500;
    return res.status(status).json({ success: false, message: err.message });
  }
});

// Refund breakdown (from finalizeGroup)
groupsRouter.get("/:groupId/refunds", userAuth, async (req, res) => {
  try {
    const { groupId } = req.params;

    const group = await Group.findById(groupId);
    if (!group) {
      return res
        .status(404)
        .json({ success: false, message: "Group not found" });
    }

    const isAdmin = group.admin.toString() === req.user._id.toString();
    const isParticipant = (group.participants || []).some(
      (p) => (p.user?._id || p.user).toString() === req.user._id.toString(),
    );
    if (!isAdmin && !isParticipant) {
      return res.status(403).json({
        success: false,
        message: "Forbidden: not a member of this group",
      });
    }

    const latest = await SettlementRecord.findOne({ group: groupId })
      .sort({ createdAt: -1 })
      .populate("perUser.user", "firstName lastName emailId")
      .lean();

    if (!latest) {
      return res.status(404).json({ success: false, message: "No refunds yet" });
    }

    return res.json({ success: true, settlement: latest });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
});

// (Removed) Autopay endpoint

// Create milestones for a group
groupsRouter.post("/:groupId/create-milestone", userAuth, async (req, res) => {
  try {
    const { groupId } = req.params;
    const { milestones } = req.body; // Array of milestone objects

    const group = await Group.findById(groupId);
    if (!group) {
      return res
        .status(404)
        .json({ success: false, message: "Group not found" });
    }

    // Any group member (including admin) can create milestones
    const isAdmin = group.admin.toString() === req.user._id.toString();
    const isParticipant = (group.participants || []).some(
      (p) => p.user.toString() === req.user._id.toString(),
    );
    if (!isAdmin && !isParticipant) {
      return res.status(403).json({
        success: false,
        message: "Only group members can create milestones",
      });
    }

    if (!group.finternetIntentId) {
      return res.status(400).json({
        success: false,
        message: "Payment intent not created yet",
      });
    }

    const createdMilestones = [];

    // Create each milestone via Finternet API
    for (const milestone of milestones) {
      const finternetResponse = await fetch(
        `https://api.fmm.finternetlab.io/api/v1/payment-intents/${group.finternetIntentId}/escrow/milestones`,
        {
          method: "POST",
          headers: {
            "X-API-Key": process.env.FINTERNET_API_KEY,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            milestoneIndex: milestone.milestoneIndex,
            description: milestone.description,
            amount: milestone.amount.toString(),
            percentage: milestone.percentage,
          }),
        },
      );

      const milestoneData = await finternetResponse.json();

      if (!finternetResponse.ok) {
        return res.status(400).json({
          success: false,
          message: `Failed to create milestone ${milestone.milestoneIndex}`,
          error: milestoneData,
        });
      }

      createdMilestones.push({
        finternetMilestoneId: milestoneData.data.id,
        index: milestone.milestoneIndex,
        description: milestone.description,
        amount: milestone.amount,
        percentage: milestone.percentage,
        status: "PENDING",
      });
    }

    // Store milestones in group document
    group.milestones = createdMilestones;
    await group.save();

    console.log("[Finternet] Created milestones:", {
      groupId: groupId,
      count: createdMilestones.length,
      milestones: createdMilestones.map((m) => ({
        index: m.index,
        amount: m.amount,
      })),
    });

    res.status(201).json({
      success: true,
      message: "Milestones created",
      milestones: createdMilestones,
    });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// 4. Group-scoped expense and balances endpoints
groupsRouter.get(
  "/:groupId/expenses",
  userAuth,
  expenseController.getGroupExpenses,
);
groupsRouter.post(
  "/:groupId/expenses",
  userAuth,
  expenseController.postExpense,
);
// Multipart variant used when proof image is required (member expense > 1000)
groupsRouter.post(
  "/:groupId/expenses-with-proof",
  userAuth,
  upload.single("proof"),
  expenseController.postExpenseWithProof,
);
groupsRouter.post(
  "/:groupId/expenses/:expenseId/approve",
  userAuth,
  expenseController.approveExpenseByAdmin,
);
groupsRouter.post(
  "/:groupId/expenses/:expenseId/reject",
  userAuth,
  expenseController.rejectExpenseByAdmin,
);
groupsRouter.get(
  "/:groupId/balances",
  userAuth,
  expenseController.getGroupBalances,
);
groupsRouter.get(
  "/:groupId/locking-fund-breakdown",
  userAuth,
  expenseController.getLockingFundBreakdown,
);

// OCR + Analyze receipt (multipart/form-data)
groupsRouter.post(
  "/:groupId/analyze-receipt",
  userAuth,
  upload.single("image"),
  expenseController.analyzeReceipt,
);


// 5. Get a single group by id (with participants)
// (Must come AFTER specific routes like /my or /join)
groupsRouter.get("/:groupId", userAuth, async (req, res) => {
  try {
    const { groupId } = req.params;
    const group = await Group.findById(groupId).populate(
      "participants.user",
      "firstName lastName emailId",
    );
    if (!group)
      return res
        .status(404)
        .json({ success: false, message: "Group not found" });
    // Enforce membership visibility: only admin or participants can view group
    const isAdmin = group.admin.toString() === req.user._id.toString();
    const isParticipant = group.participants.some(
      (p) =>
        p.user._id?.toString?.() === req.user._id.toString() ||
        p.user.toString?.() === req.user._id.toString(),
    );
    if (!isAdmin && !isParticipant) {
      return res.status(403).json({
        success: false,
        message: "Forbidden: not a member of this group",
      });
    }
    res.json({ success: true, group });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// MOVE THIS TO THE VERY END
module.exports = groupsRouter;
