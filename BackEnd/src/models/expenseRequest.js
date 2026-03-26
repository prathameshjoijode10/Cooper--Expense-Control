const mongoose = require("mongoose");

const expenseRequestSchema = new mongoose.Schema(
  {
    group: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Group",
      required: true,
      index: true,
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
    currency: {
      type: String,
      default: "INR",
    },
    requestedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
      index: true,
    },

    splitMethod: {
      type: String,
      enum: ["equal", "exact", "percent", "shares"],
      default: "equal",
    },
    splits: {
      type: Array,
      default: [],
    },

    bill: {
      type: Object,
      default: null,
    },

    vetoThreshold: {
      type: Number,
      required: true,
    },
    votesNeeded: {
      type: Number,
      required: true,
    },
    approvedBy: {
      type: [mongoose.Schema.Types.ObjectId],
      ref: "User",
      default: [],
    },

    status: {
      type: String,
      enum: ["PENDING_APPROVAL", "AUTHORIZED", "REJECTED"],
      default: "PENDING_APPROVAL",
      index: true,
    },

    authorizedAt: Date,
    rejectedAt: Date,

    // Once authorized, we create the actual Expense and link it here
    expense: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Expense",
    },
  },
  { timestamps: true },
);

module.exports = mongoose.model("ExpenseRequest", expenseRequestSchema);
