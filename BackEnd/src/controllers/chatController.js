const path = require("path");
require("dotenv").config({ path: path.join(__dirname, "..", "..", ".env") });

const Group = require("../models/group");
const Wallet = require("../models/wallet");
const Expense = require("../models/expense");

const { toPaise, fromPaiseNumber } = require("../utils/money");

function clampHistory(history, max = 10) {
  if (!Array.isArray(history)) return [];
  return history
    .filter((m) => m && (m.role === "user" || m.role === "assistant") && typeof m.content === "string")
    .slice(-max)
    .map((m) => ({ role: m.role, content: m.content.slice(0, 4000) }));
}

async function callGroq({ system, user, history, context }) {
  const apiKey = process.env.GROQ_API_KEY;
  if (!apiKey) {
    const err = new Error(
      "Missing GROQ_API_KEY (set it in BackEnd/.env and restart the backend)",
    );
    err.statusCode = 500;
    throw err;
  }

  const model = process.env.GROQ_MODEL || "llama-3.1-70b-versatile";

  const messages = [
    {
      role: "system",
      content: system,
    },
    {
      role: "system",
      content: `CONTEXT (authoritative JSON)\n${JSON.stringify(context)}`,
    },
    ...clampHistory(history),
    {
      role: "user",
      content: user,
    },
  ];

  const resp = await fetch("https://api.groq.com/openai/v1/chat/completions", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      model,
      messages,
      temperature: 0.2,
      max_tokens: 700,
    }),
  });

  const data = await resp.json().catch(() => ({}));
  if (!resp.ok) {
    const err = new Error(data?.error?.message || "Groq request failed");
    err.statusCode = 502;
    throw err;
  }

  const content = data?.choices?.[0]?.message?.content;
  return typeof content === "string" ? content : "";
}

function requireMessage(req) {
  const message = typeof req.body?.message === "string" ? req.body.message.trim() : "";
  if (!message) {
    const err = new Error("message is required");
    err.statusCode = 400;
    throw err;
  }
  if (message.length > 4000) {
    const err = new Error("message too long");
    err.statusCode = 400;
    throw err;
  }
  return message;
}

function isGroupMember(group, userId) {
  const uid = userId.toString();
  if (group.admin?.toString?.() === uid) return true;
  return (group.participants || []).some((p) => (p.user?._id || p.user).toString() === uid);
}

async function buildGroupContext({ groupId, userId }) {
  const group = await Group.findById(groupId)
    .populate("participants.user", "firstName lastName emailId")
    .lean();
  if (!group) {
    const err = new Error("Group not found");
    err.statusCode = 404;
    throw err;
  }
  if (!isGroupMember(group, userId)) {
    const err = new Error("Forbidden: not a member of this group");
    err.statusCode = 403;
    throw err;
  }

  let wallet = null;
  if (group.poolWallet) {
    wallet = await Wallet.findById(group.poolWallet).select({ balance: 1, balancePaise: 1, currency: 1, status: 1 }).lean();
  }

  const expenses = await Expense.find({ group: groupId })
    .select({
      title: 1,
      amount: 1,
      amountPaise: 1,
      poolCoveredAmount: 1,
      poolCoveredAmountPaise: 1,
      currency: 1,
      status: 1,
      paidBy: 1,
      splits: 1,
      createdAt: 1,
    })
    .sort({ createdAt: -1 })
    .limit(200)
    .lean();

  const vaultPaise = wallet
    ? (Number.isInteger(wallet.balancePaise) ? wallet.balancePaise : Number(toPaise(wallet.balance) || 0))
    : Number(toPaise(group.totals?.remaining || 0) || 0);

  return {
    type: "group",
    group: {
      id: group._id,
      name: group.name,
      currency: group.currency || "INR",
      status: group.status,
      totals: group.totals,
      totalDepositedPaise: group.totalDepositedPaise,
      totalVaultDeductedPaise: group.totalVaultDeductedPaise,
      totalSpentPaise: group.totalSpentPaise,
    },
    vault: {
      balancePaise: vaultPaise,
      balance: fromPaiseNumber(vaultPaise),
      currency: wallet?.currency || group.currency || "INR",
      status: wallet?.status,
    },
    participants: (group.participants || []).map((p) => ({
      userId: p.user?._id || p.user,
      name: p.user ? `${p.user.firstName || ""} ${p.user.lastName || ""}`.trim() : "",
      deposited: p.deposited,
      depositedAmountPaise: p.depositedAmountPaise,
      depositAmount: p.depositAmount,
    })),
    expenses,
    note: "Expense list capped to latest 200 for context. Ask for a date range if needed.",
  };
}

async function buildGeneralContext({ userId }) {
  const groups = await Group.find({
    $or: [{ admin: userId }, { "participants.user": userId }],
  })
    .select({ _id: 1, name: 1, currency: 1 })
    .lean();

  const groupIds = groups.map((g) => g._id);
  const expenses = await Expense.find({ group: { $in: groupIds } })
    .select({
      group: 1,
      title: 1,
      amount: 1,
      amountPaise: 1,
      poolCoveredAmount: 1,
      poolCoveredAmountPaise: 1,
      currency: 1,
      status: 1,
      createdAt: 1,
    })
    .sort({ createdAt: -1 })
    .limit(100)
    .lean();

  return {
    type: "general",
    userId,
    groups: groups.map((g) => ({ id: g._id, name: g.name, currency: g.currency || "INR" })),
    recentExpenses: expenses,
    note: "Recent expense list capped to latest 100 across your groups.",
  };
}

const SYSTEM_PROMPT =
  "You are an assistant for an expense-splitting app. Answer ONLY using the provided CONTEXT JSON. " +
  "If the user asks for data not present, ask a clarifying question or say it's unavailable. " +
  "Never mention API keys or internal secrets. Keep answers concise and actionable.";

exports.groupChat = async (req, res) => {
  try {
    const message = requireMessage(req);
    const { groupId } = req.params;
    const history = req.body?.history;

    const context = await buildGroupContext({ groupId, userId: req.user._id });
    const reply = await callGroq({
      system: SYSTEM_PROMPT,
      user: message,
      history,
      context,
    });

    return res.json({ success: true, reply });
  } catch (err) {
    const status = err?.statusCode || 500;
    return res.status(status).json({ success: false, message: err.message });
  }
};

exports.generalChat = async (req, res) => {
  try {
    const message = requireMessage(req);
    const history = req.body?.history;

    const context = await buildGeneralContext({ userId: req.user._id });
    const reply = await callGroq({
      system: SYSTEM_PROMPT,
      user: message,
      history,
      context,
    });

    return res.json({ success: true, reply });
  } catch (err) {
    const status = err?.statusCode || 500;
    return res.status(status).json({ success: false, message: err.message });
  }
};
