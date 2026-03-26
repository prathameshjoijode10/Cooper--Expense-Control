const path = require("path");
require("dotenv").config({ path: path.join(__dirname, "..", ".env") });

// Debug: Check if env variables loaded
console.log("=== ENV VARIABLES CHECK ===");
console.log(
  "FINTERNET_API_KEY:",
  process.env.FINTERNET_API_KEY ? "[set]" : "[missing]",
);
console.log(
  "RAZORPAY_KEY_ID:",
  process.env.RAZORPAY_KEY_ID ? "[set]" : "[missing]",
);
console.log(
  "RAZORPAY_KEY_SECRET:",
  process.env.RAZORPAY_KEY_SECRET ? "[set]" : "[missing]",
);
console.log(
  "GROQ_API_KEY:",
  process.env.GROQ_API_KEY ? "[set]" : "[missing]",
);
console.log("GROQ_MODEL:", process.env.GROQ_MODEL || "[default]");
console.log("NODE_ENV:", process.env.NODE_ENV);
console.log("PORT:", process.env.PORT);
console.log("==========================");

const express = require("express");
const app = express();
const connectDB = require("./config/databse");
const cookieParser = require("cookie-parser");
const cors = require("cors");
const { startStagnantDebtPenaltyJob } = require("./jobs/stagnantDebtPenalty");
app.use(express.json());
app.use(cookieParser());
// CORS: allow local dev origins and optional env override
const allowedOrigins = [
  process.env.FRONTEND_ORIGIN || "http://localhost:5173",
  "http://localhost:5174",
];

app.use(
  cors({
    credentials: true,
    origin: function (origin, callback) {
      if (!origin) return callback(null, true); // allow same-origin/non-browser requests
      if (allowedOrigins.includes(origin)) return callback(null, true);
      return callback(new Error("Not allowed by CORS"));
    },
  }),
);
// middleware

// root route
app.get("/", (req, res) => {
  res.send("Hello");
});

const authRouter = require("./routes/auth");
const groupsRouter = require("./routes/groups");
const poolsRouter = require("./routes/pools");
const chatRouter = require("./routes/chat");

app.use("/", authRouter);
app.use("/groups", groupsRouter);
app.use("/pools", poolsRouter);
app.use("/chat", chatRouter);

// connect DB then start server
connectDB()
  .then(() => {
    console.log("DB connection Success");

    const PORT = 7777;
    app.listen(PORT, () => {
      console.log(`Listening on port ${PORT}`);
      try {
        startStagnantDebtPenaltyJob();
        console.log("Stagnant debt penalty job scheduled");
      } catch (e) {
        console.warn("Failed to start stagnant debt penalty job:", e?.message || e);
      }
    });
  })
  .catch((err) => {
    console.error("DB connection failed:", err.message);
  });
