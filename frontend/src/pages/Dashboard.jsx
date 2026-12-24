import { useCallback, useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import api from '../api/client';
import { useAuth } from '../context/AuthContext';

function formatCurrency(amount) {
  return new Intl.NumberFormat('en-IN', {
    style: 'currency',
    currency: 'INR',
  }).format(amount || 0);
}

function formatDate(isoString) {
  return new Date(isoString).toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function newIdempotencyKey() {
  return crypto.randomUUID();
}

export default function Dashboard() {
  const { user, logout } = useAuth();
  const navigate = useNavigate();

  const [wallet, setWallet] = useState(null);
  const [transactions, setTransactions] = useState([]);
  const [loading, setLoading] = useState(true);
  const [pageError, setPageError] = useState('');

  // Deposit form state + reusable idempotency key for retries
  const [depositAmount, setDepositAmount] = useState('');
  const [depositNote, setDepositNote] = useState('');
  const [depositKey, setDepositKey] = useState(newIdempotencyKey);
  const [depositStatus, setDepositStatus] = useState({ type: '', message: '' });
  const [depositLoading, setDepositLoading] = useState(false);

  // Transfer form state + reusable idempotency key for retries
  const [recipientEmail, setRecipientEmail] = useState('');
  const [transferAmount, setTransferAmount] = useState('');
  const [transferNote, setTransferNote] = useState('');
  const [transferKey, setTransferKey] = useState(newIdempotencyKey);
  const [transferStatus, setTransferStatus] = useState({ type: '', message: '' });
  const [transferLoading, setTransferLoading] = useState(false);

  const loadWalletData = useCallback(async () => {
    try {
      setPageError('');
      const [walletRes, txRes] = await Promise.all([
        api.get('/wallet'),
        api.get('/wallet/transactions?limit=25'),
      ]);
      setWallet(walletRes.data.wallet);
      setTransactions(txRes.data.transactions);
    } catch (err) {
      if (err.response?.status === 401) {
        logout();
        navigate('/login');
        return;
      }
      setPageError(err.response?.data?.error || 'Failed to load wallet data');
    } finally {
      setLoading(false);
    }
  }, [logout, navigate]);

  useEffect(() => {
    loadWalletData();
  }, [loadWalletData]);

  const handleDeposit = async (e) => {
    e.preventDefault();
    if (depositLoading) return;
    setDepositStatus({ type: '', message: '' });
    setDepositLoading(true);
    try {
      const { data } = await api.post(
        '/wallet/deposit',
        { amount: depositAmount, note: depositNote },
        { headers: { 'Idempotency-Key': depositKey } }
      );
      setWallet(data.wallet);
      setTransactions((prev) =>
        prev.some((t) => t.id === data.transaction.id) ? prev : [data.transaction, ...prev]
      );
      setDepositAmount('');
      setDepositNote('');
      setDepositKey(newIdempotencyKey());
      setDepositStatus({
        type: 'success',
        message: `Deposited ${formatCurrency(data.transaction.amount)}`,
      });
    } catch (err) {
      // Keep depositKey unchanged so clicking Deposit again reuses the same key on retry
      setDepositStatus({
        type: 'error',
        message: err.response?.data?.error || 'Deposit failed. Retry safely with the same key.',
      });
    } finally {
      setDepositLoading(false);
    }
  };

  const handleTransfer = async (e) => {
    e.preventDefault();
    if (transferLoading) return;
    setTransferStatus({ type: '', message: '' });
    setTransferLoading(true);
    try {
      const { data } = await api.post(
        '/wallet/transfer',
        { recipientEmail, amount: transferAmount, note: transferNote },
        { headers: { 'Idempotency-Key': transferKey } }
      );
      setWallet(data.wallet);
      setTransactions((prev) =>
        prev.some((t) => t.id === data.transaction.id) ? prev : [data.transaction, ...prev]
      );
      setRecipientEmail('');
      setTransferAmount('');
      setTransferNote('');
      setTransferKey(newIdempotencyKey());
      setTransferStatus({
        type: 'success',
        message: `Sent ${formatCurrency(data.transaction.amount)} to ${data.transaction.counterparty.email}`,
      });
    } catch (err) {
      // Keep transferKey unchanged so clicking Send Money again reuses the same key on retry
      setTransferStatus({
        type: 'error',
        message: err.response?.data?.error || 'Transfer failed. Retry safely with the same key.',
      });
    } finally {
      setTransferLoading(false);
    }
  };

  const handleLogout = () => {
    logout();
    navigate('/login');
  };

  if (loading) {
    return (
      <div className="dashboard-container">
        <p className="loading-text">Loading wallet...</p>
      </div>
    );
  }

  return (
    <div className="dashboard-container">
      <header className="header">
        <div>
          <h1>Digital Wallet</h1>
          <p className="subtitle">
            {user?.name} ({user?.email})
          </p>
        </div>
        <button type="button" className="btn btn-secondary" onClick={handleLogout}>
          Sign Out
        </button>
      </header>

      {pageError && <div className="alert alert-error">{pageError}</div>}

      <section className="card balance-card">
        <span className="balance-label">Available Balance ({wallet?.currency || 'INR'})</span>
        <div className="balance-value">{formatCurrency(wallet?.balance)}</div>
      </section>

      <div className="actions-grid">
        <section className="card">
          <h2>Add Funds</h2>
          {depositStatus.message && (
            <div className={`alert alert-${depositStatus.type}`}>{depositStatus.message}</div>
          )}
          <form onSubmit={handleDeposit} className="form">
            <div className="form-group">
              <label htmlFor="deposit-amount">Amount (INR)</label>
              <input
                id="deposit-amount"
                type="number"
                step="0.01"
                min="0.01"
                max="100000"
                value={depositAmount}
                onChange={(e) => {
                  setDepositAmount(e.target.value);
                  setDepositKey(newIdempotencyKey());
                }}
                placeholder="100.00"
                required
              />
            </div>
            <div className="form-group">
              <label htmlFor="deposit-note">Note (optional)</label>
              <input
                id="deposit-note"
                type="text"
                maxLength={255}
                value={depositNote}
                onChange={(e) => {
                  setDepositNote(e.target.value);
                  setDepositKey(newIdempotencyKey());
                }}
                placeholder="Bank top-up"
              />
            </div>
            <button type="submit" className="btn btn-primary" disabled={depositLoading}>
              {depositLoading ? 'Processing...' : 'Deposit'}
            </button>
          </form>
        </section>

        <section className="card">
          <h2>Send Money</h2>
          {transferStatus.message && (
            <div className={`alert alert-${transferStatus.type}`}>{transferStatus.message}</div>
          )}
          <form onSubmit={handleTransfer} className="form">
            <div className="form-group">
              <label htmlFor="recipient-email">Recipient Email</label>
              <input
                id="recipient-email"
                type="email"
                value={recipientEmail}
                onChange={(e) => {
                  setRecipientEmail(e.target.value);
                  setTransferKey(newIdempotencyKey());
                }}
                placeholder="bob@example.com"
                required
              />
            </div>
            <div className="form-group">
              <label htmlFor="transfer-amount">Amount (INR)</label>
              <input
                id="transfer-amount"
                type="number"
                step="0.01"
                min="0.01"
                max="100000"
                value={transferAmount}
                onChange={(e) => {
                  setTransferAmount(e.target.value);
                  setTransferKey(newIdempotencyKey());
                }}
                placeholder="25.00"
                required
              />
            </div>
            <div className="form-group">
              <label htmlFor="transfer-note">Note (optional)</label>
              <input
                id="transfer-note"
                type="text"
                maxLength={255}
                value={transferNote}
                onChange={(e) => {
                  setTransferNote(e.target.value);
                  setTransferKey(newIdempotencyKey());
                }}
                placeholder="Lunch split"
              />
            </div>
            <button type="submit" className="btn btn-primary" disabled={transferLoading}>
              {transferLoading ? 'Sending...' : 'Send Money'}
            </button>
          </form>
        </section>
      </div>

      <section className="card">
        <div className="section-header">
          <h2>Transaction History</h2>
          <button type="button" className="btn btn-link" onClick={loadWalletData}>
            Refresh
          </button>
        </div>

        {transactions.length === 0 ? (
          <p className="empty-state">No transactions yet. Deposit funds to get started.</p>
        ) : (
          <div className="table-wrapper">
            <table className="tx-table">
              <thead>
                <tr>
                  <th>Date</th>
                  <th>Type</th>
                  <th>Details</th>
                  <th>Note</th>
                  <th className="text-right">Amount</th>
                </tr>
              </thead>
              <tbody>
                {transactions.map((tx) => {
                  const isCredit = tx.direction === 'CREDIT';
                  const detailText =
                    tx.type === 'DEPOSIT'
                      ? 'Self Deposit'
                      : isCredit
                        ? `From ${tx.counterparty?.name || tx.counterparty?.email}`
                        : `To ${tx.counterparty?.name || tx.counterparty?.email}`;

                  return (
                    <tr key={tx.id}>
                      <td>{formatDate(tx.createdAt)}</td>
                      <td>
                        <span className={`badge ${isCredit ? 'badge-credit' : 'badge-debit'}`}>
                          {tx.type}
                        </span>
                      </td>
                      <td>{detailText}</td>
                      <td className="text-muted">{tx.note || '—'}</td>
                      <td className={`text-right amount ${isCredit ? 'amount-credit' : 'amount-debit'}`}>
                        {isCredit ? '+' : '-'}
                        {formatCurrency(tx.amount)}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}
