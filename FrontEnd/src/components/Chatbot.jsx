import { useMemo, useState } from "react";
import { api } from "../utils/api";

export default function Chatbot({ title, endpoint, placeholder = "Ask about expenses…" }) {
  const [messages, setMessages] = useState([]);
  const [input, setInput] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");

  const history = useMemo(
    () => messages.slice(-10).map((m) => ({ role: m.role, content: m.content })),
    [messages],
  );

  const send = async () => {
    const text = input.trim();
    if (!text || loading) return;

    setError("");
    setLoading(true);
    setInput("");

    const nextMessages = [...messages, { role: "user", content: text }];
    setMessages(nextMessages);

    try {
      const res = await api(endpoint, {
        method: "POST",
        body: { message: text, history },
      });
      const reply = res?.reply || "";
      setMessages((prev) => [...prev, { role: "assistant", content: reply }]);
    } catch (e) {
      setError(e?.message || "Failed to send message");
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="card bg-white shadow-lg border border-slate-100">
      <div className="card-body">
        <h2 className="card-title text-slate-700 mb-2">{title}</h2>

        <div className="border border-slate-100 rounded-xl bg-slate-50 p-3 max-h-64 overflow-y-auto">
          {messages.length === 0 ? (
            <div className="text-sm text-slate-500">Ask a question to get started.</div>
          ) : (
            <div className="space-y-2">
              {messages.map((m, idx) => (
                <div
                  key={idx}
                  className={
                    m.role === "user"
                      ? "flex justify-end"
                      : "flex justify-start"
                  }
                >
                  <div
                    className={
                      m.role === "user"
                        ? "bg-emerald-500 text-white rounded-2xl px-3 py-2 text-sm max-w-[85%]"
                        : "bg-white border border-slate-200 text-slate-800 rounded-2xl px-3 py-2 text-sm max-w-[85%]"
                    }
                  >
                    {m.content}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>

        {error && <div className="text-sm text-red-600 mt-2">{error}</div>}

        <div className="mt-3 flex items-center gap-2">
          <input
            className="input input-bordered w-full bg-white border-slate-300"
            value={input}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") send();
            }}
            placeholder={placeholder}
            disabled={loading}
          />
          <button
            type="button"
            className="btn bg-emerald-500 hover:bg-emerald-600 text-white border-none"
            onClick={send}
            disabled={loading}
          >
            {loading ? "Sending…" : "Send"}
          </button>
        </div>
      </div>
    </div>
  );
}
