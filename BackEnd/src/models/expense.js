const mongoose = require("mongoose");

const billSchema = new mongoose.Schema(
  {
    source: {
      type: String,
      enum: ["ocr", "manual"],
      default: "ocr",
    },
    rawText: {
      type: String,
    },
    fileUrl: {
      type: String,
    },
  },
  { _id: false }
);

const expenseSchema = new mongoose.Schema(
  {
    group: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Group",
      required: true,
    },
    title: {
      type: String,
      trim: true,
      default: "",
    },
    amount: {
      type: Number,
      required: true,
    },

    // Canonical amount in paise (integer)
    amountPaise: {
      type: Number,
      default: 0,
      min: 0,
    },

    // Portion of this expense that was automatically covered by the group pool
    // (locking fund + topups) at the time the expense was created.
    poolCoveredAmount: {
      type: Number,
      default: 0,
      min: 0,
    },

    // Canonical pool-covered portion in paise
    poolCoveredAmountPaise: {
      type: Number,
      default: 0,
      min: 0,
    },
    currency: {
      type: String,
      default: "INR",
    },
    paidBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },
    splitMethod: {
      type: String,
      enum: ["equal", "exact", "percent", "shares"],
      default: "equal",
    },
    splits: [
      {
        user: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
        amount: { type: Number, required: true },
        percent: { type: Number },
        shares: { type: Number },
      },
    ],
    merchant: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Merchant",
    },
    paymentTxn: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Transaction",
    },
    bill: billSchema,
    status: {
      type: String,
      enum: ["pending", "approved", "rejected"],
      default: "pending",
    },
    approvedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
    },
  },
  { timestamps: true }
);

module.exports = mongoose.model("Expense", expenseSchema);
