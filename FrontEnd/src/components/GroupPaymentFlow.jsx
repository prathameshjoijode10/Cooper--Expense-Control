import { useEffect, useMemo, useState } from "react";
import axios from "axios";
import { QRCodeCanvas } from "qrcode.react";

export default function GroupPaymentFlow({
  groupId,
  initialPoolAmount,
  initialNumParticipants,
}) {
  const [step, setStep] = useState(1);
  const [loading, setLoading] = useState(false);
  const [poolAmount, setPoolAmount] = useState(0);
  const [numParticipants, setNumParticipants] = useState(0);
  const [depositPerPerson, setDepositPerPerson] = useState(0);
  const [mockTxnId, setMockTxnId] = useState("");
  const [currency, setCurrency] = useState("INR");
  const [error, setError] = useState("");
  const [showQr, setShowQr] = useState(false);

  const API_BASE = import.meta.env.VITE_API_BASE || "http://localhost:7777";

  const upiVpa = import.meta.env.VITE_UPI_VPA || "test@upi";
  const upiPayeeName = import.meta.env.VITE_UPI_PAYEE_NAME || "Group Pool";
  const upiNote = `Group ${groupId} pool`;

  const upiUri = useMemo(() => {
    const amt = Number(poolAmount || 0);
    const am = Number.isFinite(amt) ? amt.toFixed(2) : "0.00";
    return `upi://pay?pa=${encodeURIComponent(upiVpa)}&pn=${encodeURIComponent(
      upiPayeeName,
    )}&am=${encodeURIComponent(am)}&cu=INR&tn=${encodeURIComponent(upiNote)}`;
  }, [poolAmount, upiVpa, upiPayeeName, upiNote]);

  useEffect(() => {
    (async () => {
      try {
        setError("");
        const res = await axios.get(`${API_BASE}/groups/${groupId}`, {
          withCredentials: true,
        });
        const g = res.data?.group;
        const participants = g?.participants || [];
        const perPerson = Number(g?.depositAmountPerPerson || 0);
        const count = participants.length;
        const total = Number((perPerson * count).toFixed(2));

        setDepositPerPerson(perPerson);
        setNumParticipants(count);
        setPoolAmount(Number.isFinite(total) ? total : 0);
        setCurrency(g?.currency || "INR");

        // allow optional prop override if provided
        if (initialPoolAmount !== undefined && initialPoolAmount !== null) {
          setPoolAmount(Number(initialPoolAmount) || total);
        }
        if (
          initialNumParticipants !== undefined &&
          initialNumParticipants !== null
        ) {
          setNumParticipants(Number(initialNumParticipants) || count);
        }
      } catch (e) {
        setError(e?.response?.data?.message || "Failed to load group");
      }
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [groupId]);

  const handleShowQr = () => {
    setError("");
    setShowQr(true);
  };

  const handleMarkPaid = async () => {
    setLoading(true);
    setError("");

    try {
      const { data } = await axios.post(
        `${API_BASE}/groups/${groupId}/mock-upi-paid`,
        {},
        { withCredentials: true },
      );

      setMockTxnId(data?.mockTxnId || "");
      setStep(2);
      window.dispatchEvent(new CustomEvent("poolUpdated"));
    } catch (err) {
      console.error("[Frontend Error]", err.response?.data || err.message);
      setError(
        err?.response?.data?.details ||
          err?.response?.data?.message ||
          "Failed to mark as paid",
      );
    } finally {
      setLoading(false);
    }
  };

  const handleCreateNewIntent = () => {
    setStep(1);
    setError("");
    setMockTxnId("");
    setShowQr(false);
  };

  return (
    <div
      style={{ padding: "20px", border: "1px solid #ddd", borderRadius: "8px" }}
    >
      <h2>🏊 Group Payment Pool</h2>

      {/* Step 1: Create Intent */}
      {step === 1 && (
        <div>
          <h3>Step 1: Initialize Payment Pool</h3>
          <div style={{ marginBottom: "10px" }}>
            <div style={{ marginBottom: 6 }}>
              <strong>Deposit per person:</strong> {depositPerPerson} {currency}
            </div>
            <div style={{ marginBottom: 6 }}>
              <strong>Participants:</strong> {numParticipants}
            </div>
            <div>
              <strong>Total pool amount:</strong> {poolAmount} {currency}
            </div>
          </div>
          {error && (
            <div style={{ color: "red", marginBottom: "10px" }}>{error}</div>
          )}

          {!showQr ? (
            <button
              onClick={handleShowQr}
              disabled={loading}
              style={{
                padding: "10px 20px",
                backgroundColor: loading ? "#ccc" : "var(--color-emerald-600)",
                color: "white",
                border: "none",
                borderRadius: "4px",
                cursor: loading ? "not-allowed" : "pointer",
              }}
            >
              Show QR Code
            </button>
          ) : (
            <div style={{ marginTop: 12 }}>
              <div style={{ display: "flex", justifyContent: "center" }}>
                <QRCodeCanvas value={upiUri} size={256} />
              </div>
              <div style={{ marginTop: 8, textAlign: "center", fontSize: 12 }}>
                Scan with any UPI app
              </div>
              <div style={{ marginTop: 8, textAlign: "center", fontSize: 12 }}>
                UPI: {upiVpa}
              </div>

              <div style={{ display: "flex", gap: 10, justifyContent: "center", marginTop: 12 }}>
                <button
                  onClick={handleMarkPaid}
                  disabled={loading}
                  style={{
                    padding: "10px 20px",
                    backgroundColor: loading ? "#ccc" : "#28a745",
                    color: "white",
                    border: "none",
                    borderRadius: "4px",
                    cursor: loading ? "not-allowed" : "pointer",
                  }}
                >
                  {loading ? "Marking..." : "Paid via UPI"}
                </button>
              </div>
            </div>
          )}
        </div>
      )}

      {/* Step 2: Show Payment URL */}
      {step === 2 && (
        <div
          style={{
            backgroundColor: "#f0f8ff",
            padding: "15px",
            borderRadius: "4px",
          }}
        >
          <h3>✅ Paid via UPI</h3>
          <div style={{ marginBottom: "10px" }}>Transaction marked complete.</div>
          {mockTxnId && (
            <div style={{ marginBottom: "10px" }}>
              <strong>Txn Ref:</strong>
              <code
                style={{
                  display: "block",
                  wordBreak: "break-all",
                  marginTop: "5px",
                }}
              >
                {mockTxnId}
              </code>
            </div>
          )}
          <button
            onClick={handleCreateNewIntent}
            style={{
              padding: "10px 20px",
              backgroundColor: "#007bff",
              color: "white",
              border: "none",
              borderRadius: "4px",
              cursor: "pointer",
            }}
          >
            Pay Again
          </button>
        </div>
      )}
    </div>
  );
}
