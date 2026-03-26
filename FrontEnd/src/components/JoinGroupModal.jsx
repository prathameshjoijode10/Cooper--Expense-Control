import { useState } from 'react';
import axios from 'axios';
import { QRCodeCanvas } from 'qrcode.react';

export default function JoinGroupModal({ open, onClose, onJoined }) {
  const [inviteLink, setInviteLink] = useState('');
  const [step, setStep] = useState('enter'); // enter | pay
  const [preview, setPreview] = useState(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');

  const API_BASE = import.meta.env.VITE_API_BASE || 'http://localhost:7777';
  const UPI_VPA = import.meta.env.VITE_UPI_VPA || 'test@upi';
  const PAYEE = import.meta.env.VITE_UPI_PAYEE_NAME || 'Group Admin';

  const parseGroupId = (link) => {
    if (!link) return '';
    // Try to extract ID from /join/{id}
    const m = link.match(/\/join\/([a-f0-9]{24})/i);
    if (m) return m[1];
    // If user pasted raw ID
    if (/^[a-f0-9]{24}$/i.test(link)) return link;
    return '';
  };

  const handleSubmit = async (e) => {
    e.preventDefault();
    setError('');
    const groupId = parseGroupId(inviteLink.trim());
    if (!groupId) {
      setError('Please paste a valid invite link or group ID');
      return;
    }
    setLoading(true);
    try {
      const res = await axios.post(
        `${API_BASE}/groups/join/preview`,
        { groupId },
        { withCredentials: true }
      );
      setPreview(res.data?.group || null);
      setStep('pay');
    } catch (err) {
      setError(err?.response?.data?.message || 'Failed to join group');
    } finally {
      setLoading(false);
    }
  };

  const reset = () => {
    setInviteLink('');
    setPreview(null);
    setStep('enter');
    setError('');
  };

  const upiUri = (() => {
    const amt = Number(preview?.depositAmountPerPerson || 0);
    const am = Number.isFinite(amt) ? amt.toFixed(2) : '0.00';
    const note = preview?._id ? `Join ${preview.name}` : 'Join group';
    return `upi://pay?pa=${encodeURIComponent(UPI_VPA)}&pn=${encodeURIComponent(
      PAYEE
    )}&am=${encodeURIComponent(am)}&cu=INR&tn=${encodeURIComponent(note)}`;
  })();

  const completeJoin = async () => {
    const groupId = preview?._id;
    if (!groupId) {
      setError('Missing group preview');
      return;
    }
    setLoading(true);
    setError('');
    try {
      const res = await axios.post(
        `${API_BASE}/groups/join`,
        { groupId, mockUpiPaid: true },
        { withCredentials: true }
      );
      onJoined?.(res.data?.group || res.data);
      onClose?.();
      reset();
    } catch (err) {
      setError(err?.response?.data?.message || 'Failed to join group');
    } finally {
      setLoading(false);
    }
  };

  return (
    <dialog open={open} className="modal">
      <div className="modal-box bg-white text-black">
        <h3 className="font-bold text-lg mb-4 ">Join a group</h3>

        {step === 'enter' && (
          <form onSubmit={handleSubmit} className="grid grid-cols-1 gap-4">
            <input
              type="text"
              placeholder="Paste invite link or Group ID"
              className="input input-bordered bg-white text-black"
              value={inviteLink}
              onChange={(e) => setInviteLink(e.target.value)}
              required
            />
            {error && <p className="text-red-600 text-sm">{error}</p>}
            <div className="modal-action">
              <button type="button" className="btn" onClick={() => { onClose?.(); reset(); }} disabled={loading}>Close</button>
              <button type="submit" className="btn btn-primary" disabled={loading}>
                {loading ? 'Loading…' : 'Continue'}
              </button>
            </div>
          </form>
        )}

        {step === 'pay' && preview && (
          <div className="space-y-3">
            <div className="p-3 rounded border border-slate-200 bg-slate-50">
              <div className="font-semibold text-slate-800">{preview.name}</div>
              <div className="text-sm text-slate-600">
                Locking amount: <span className="font-semibold">{preview.depositAmountPerPerson}</span> {preview.currency}
              </div>
            </div>

            <div className="flex flex-col items-center gap-3 py-2">
              <QRCodeCanvas value={upiUri} size={256} />
              <div className="text-xs text-slate-500">Scan & pay using any UPI app</div>
              <div className="text-xs text-slate-500">UPI: {UPI_VPA}</div>
            </div>

            {error && <p className="text-red-600 text-sm">{error}</p>}

            <div className="modal-action">
              <button type="button" className="btn" onClick={() => setStep('enter')} disabled={loading}>Back</button>
              <button type="button" className="btn btn-primary" onClick={completeJoin} disabled={loading}>
                {loading ? 'Confirming…' : 'Paid via UPI'}
              </button>
            </div>
          </div>
        )}
      </div>
    </dialog>
  );
}
