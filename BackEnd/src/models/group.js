const mongoose = require("mongoose");

const participantSchema = new mongoose.Schema(
  {
    user: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },
    role: {
      type: String,
      enum: ["admin", "member"],
      default: "member",
    },
    joinedAt: {
      type: Date,
      default: Date.now,
    },
    depositAmount: {
      type: Number,
      default: 0,
    },

    // Canonical per-member contribution (paise) for refunds and audits
    depositedAmountPaise: {
      type: Number,
      default: 0,
      min: 0,
    },
    depositCurrency: {
      type: String,
      default: "INR",
    },
    deposited: {
      type: Boolean,
      default: false,
    },
    depositTxn: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Transaction",
    },

    // Used by nightly job to track how long this participant has been in debt (negative balance)
    negativeSince: {
      type: Date,
    },
  },
  { _id: false },
);

const groupSchema = new mongoose.Schema(
  {
    name: {
      type: String,
      required: true,
      trim: true,
    },
    description: {
      type: String,
    },
    admin: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },
    depositAmountPerPerson: {
      type: Number,
      required: true,
    },
    currency: {
      type: String,
      default: "INR",
    },

    // --- NEW FIELD ---
    // This stores the 'POOL_XYZ' string you generate.
    // You will send THIS string to Finternet as 'settlementDestination'.
    finternetWalletId: {
      type: String,
      unique: true,
      sparse: true,
      trim: true,
    },

    // You can keep this if you use the wallet.js model for internal logic,
    // otherwise you can rely on 'totals' below.
    poolWallet: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Wallet",
    },

    // --- Unified Vault (paise integer) ---
    // Total deposits into the shared vault across all members.
    totalDepositedPaise: {
      type: Number,
      default: 0,
      min: 0,
    },
    // Total deducted from vault to cover expenses (sum of poolCoveredAmountPaise of approved expenses).
    totalVaultDeductedPaise: {
      type: Number,
      default: 0,
      min: 0,
    },

    // Total approved expense amount (paise). This is not the same as vault deduction.
    totalSpentPaise: {
      type: Number,
      default: 0,
      min: 0,
    },
    // Convenience rupee mirror (kept in sync by helper)
    totalDeposited: {
      type: Number,
      default: 0,
      min: 0,
    },
    // userId -> total deposited (paise)
    contributionMap: {
      type: Map,
      of: Number,
      default: {},
    },

    participants: {
      type: [participantSchema],
      default: [],
    },
    status: {
      type: String,
      enum: ["open", "active", "settling", "settled", "cancelled"],
      default: "open",
    },
    totals: {
      deposited: { type: Number, default: 0 },
      spent: { type: Number, default: 0 },
      remaining: { type: Number, default: 0 },
    },

    // Finternet Milestone Payment Integration
    finternetIntentId: {
      type: String,
      sparse: true,
    },

    // Razorpay Payment Pool Integration
    razorpayOrderId: {
      type: String,
      sparse: true,
      trim: true,
    },
    razorpayPaymentId: {
      type: String,
      sparse: true,
      trim: true,
    },
    razorpaySignature: {
      type: String,
      sparse: true,
      trim: true,
    },

    poolAmount: {
      type: Number,
      description: "Total amount for the shared escrow pool",
    },

    // Reference to Pool document
    poolId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Pool",
      sparse: true,
    },

    paymentStatus: {
      type: String,
      enum: [
        "AWAITING_CONTRIBUTIONS",
        "FUNDED",
        "PROCESSING",
        "SUCCEEDED",
        "SETTLED",
        "FINAL",
      ],
      default: "AWAITING_CONTRIBUTIONS",
    },

    milestones: [
      {
        finternetMilestoneId: String,
        index: Number,
        description: String,
        amount: Number,
        percentage: Number,
        status: {
          type: String,
          enum: ["PENDING", "COMPLETED", "RELEASED"],
          default: "PENDING",
        },
        completedAt: Date,
        completedBy: mongoose.Schema.Types.ObjectId,
        releasedAt: Date,
        releasedAmount: Number,
      },
    ],

    distributions: [
      {
        user: mongoose.Schema.Types.ObjectId,
        milestoneIndex: Number,
        amount: Number,
        status: {
          type: String,
          enum: ["PENDING", "RELEASED", "SETTLED"],
          default: "PENDING",
        },
        releasedAt: Date,
      },
    ],
  },
  { timestamps: true },
);

// Index for fast lookups when Finternet sends a webhook or callback
groupSchema.index({ finternetWalletId: 1 }, { unique: true, sparse: true });

module.exports = mongoose.model("Group", groupSchema);
