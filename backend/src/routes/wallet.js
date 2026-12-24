const crypto = require('crypto');
const express = require('express');
const { v4: uuidv4 } = require('uuid');
const pool = require('../db/pool');
const { BANK_WALLET_ID } = require('../db/init');
const { authenticateToken } = require('../middleware/auth');
const { parseAmountToPaise, paiseToRupees } = require('../utils/money');

const router = express.Router();

router.use(authenticateToken);

function getIdempotencyKey(req) {
  const raw = req.get('Idempotency-Key');
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 255) return null;
  return trimmed;
}

function hashPayload(payload) {
  return crypto.createHash('sha256').update(JSON.stringify(payload)).digest('hex');
}

async function checkIdempotency(client, userId, idempotencyKey, requestHash) {
  // Serialize concurrent requests sharing the same (userId, idempotencyKey)
  await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`${userId}:${idempotencyKey}`]);

  const existing = await client.query(
    `SELECT request_hash, response_status, response_body
     FROM idempotency_keys
     WHERE user_id = $1 AND idempotency_key = $2`,
    [userId, idempotencyKey]
  );

  if (existing.rowCount === 0) {
    return null;
  }

  const row = existing.rows[0];
  if (row.request_hash !== requestHash) {
    return {
      conflict: true,
      status: 409,
      body: { error: 'Idempotency-Key already used with different request data' },
    };
  }

  return {
    conflict: false,
    status: row.response_status,
    body: row.response_body,
  };
}

async function saveIdempotency(client, userId, idempotencyKey, endpoint, requestHash, status, body) {
  await client.query(
    `INSERT INTO idempotency_keys (id, user_id, idempotency_key, endpoint, request_hash, response_status, response_body)
     VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb)`,
    [uuidv4(), userId, idempotencyKey, endpoint, requestHash, status, JSON.stringify(body)]
  );
}

router.get('/', async (req, res, next) => {
  try {
    const result = await pool.query(
      `SELECT w.id, w.balance_paise, w.currency, u.name, u.email
       FROM wallets w
       JOIN users u ON u.id = w.user_id
       WHERE w.user_id = $1`,
      [req.user.id]
    );

    if (result.rowCount === 0) {
      return res.status(404).json({ error: 'Wallet not found' });
    }

    const row = result.rows[0];
    return res.json({
      wallet: {
        id: row.id,
        balancePaise: Number(row.balance_paise),
        balance: paiseToRupees(row.balance_paise),
        currency: row.currency,
      },
      user: {
        id: req.user.id,
        name: row.name,
        email: row.email,
      },
    });
  } catch (err) {
    return next(err);
  }
});

router.post('/deposit', async (req, res, next) => {
  const idempotencyKey = getIdempotencyKey(req);
  if (!idempotencyKey) {
    return res.status(400).json({ error: 'Idempotency-Key header is required' });
  }

  const { amount, note } = req.body || {};
  const amountPaise = parseAmountToPaise(amount);

  if (!amountPaise) {
    return res.status(400).json({
      error: 'Amount must be a positive number with at most 2 decimal places (max ₹1,00,000)',
    });
  }

  const cleanNote = typeof note === 'string' && note.trim() ? note.trim().slice(0, 255) : 'Wallet deposit';
  const requestHash = hashPayload({ endpoint: 'deposit', amountPaise, note: cleanNote });
  const client = await pool.connect();

  try {
    await client.query('BEGIN');

    const cached = await checkIdempotency(client, req.user.id, idempotencyKey, requestHash);
    if (cached) {
      await client.query('ROLLBACK');
      return res.status(cached.status).json(cached.body);
    }

    const userWalletRes = await client.query(
      'SELECT id FROM wallets WHERE user_id = $1 AND is_system = FALSE',
      [req.user.id]
    );
    if (userWalletRes.rowCount === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Wallet not found' });
    }
    const userWalletId = userWalletRes.rows[0].id;

    // Lock BANK wallet and user wallet in fixed id order
    await client.query(
      `SELECT id, balance_paise
       FROM wallets
       WHERE id = ANY($1::uuid[])
       ORDER BY id ASC
       FOR UPDATE`,
      [[BANK_WALLET_ID, userWalletId]]
    );

    // Debit system BANK wallet
    await client.query(
      `UPDATE wallets
       SET balance_paise = balance_paise - $1, updated_at = NOW()
       WHERE id = $2`,
      [amountPaise, BANK_WALLET_ID]
    );

    // Credit user wallet
    const updatedRes = await client.query(
      `UPDATE wallets
       SET balance_paise = balance_paise + $1, updated_at = NOW()
       WHERE id = $2
       RETURNING id, balance_paise, currency`,
      [amountPaise, userWalletId]
    );

    const txId = uuidv4();
    const referenceId = uuidv4();
    const txRes = await client.query(
      `INSERT INTO transactions (id, reference_id, type, sender_wallet_id, receiver_wallet_id, amount_paise, note, status)
       VALUES ($1, $2, 'DEPOSIT', $3, $4, $5, $6, 'COMPLETED')
       RETURNING id, reference_id, type, amount_paise, note, status, created_at`,
      [txId, referenceId, BANK_WALLET_ID, userWalletId, amountPaise, cleanNote]
    );

    // Double-entry ledger: debit BANK (-amountPaise) and credit user (+amountPaise)
    await client.query(
      `INSERT INTO ledger_entries (id, transaction_id, wallet_id, amount_paise)
       VALUES ($1, $2, $3, $4), ($5, $2, $6, $7)`,
      [uuidv4(), txId, BANK_WALLET_ID, -amountPaise, uuidv4(), userWalletId, amountPaise]
    );

    const updatedWallet = updatedRes.rows[0];
    const tx = txRes.rows[0];
    const responseBody = {
      wallet: {
        id: updatedWallet.id,
        balancePaise: Number(updatedWallet.balance_paise),
        balance: paiseToRupees(updatedWallet.balance_paise),
        currency: updatedWallet.currency,
      },
      transaction: {
        id: tx.id,
        referenceId: tx.reference_id,
        type: tx.type,
        direction: 'CREDIT',
        amountPaise: Number(tx.amount_paise),
        amount: paiseToRupees(tx.amount_paise),
        note: tx.note,
        status: tx.status,
        createdAt: tx.created_at,
      },
    };

    await saveIdempotency(client, req.user.id, idempotencyKey, 'deposit', requestHash, 201, responseBody);
    await client.query('COMMIT');

    return res.status(201).json(responseBody);
  } catch (err) {
    await client.query('ROLLBACK');
    return next(err);
  } finally {
    client.release();
  }
});

router.post('/transfer', async (req, res, next) => {
  const idempotencyKey = getIdempotencyKey(req);
  if (!idempotencyKey) {
    return res.status(400).json({ error: 'Idempotency-Key header is required' });
  }

  const { recipientEmail, amount, note } = req.body || {};
  const normalizedRecipient = typeof recipientEmail === 'string' ? recipientEmail.trim().toLowerCase() : '';

  if (!normalizedRecipient || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalizedRecipient)) {
    return res.status(400).json({ error: 'Valid recipient email is required' });
  }

  if (normalizedRecipient === req.user.email) {
    return res.status(400).json({ error: 'Cannot transfer money to your own wallet' });
  }

  const amountPaise = parseAmountToPaise(amount);
  if (!amountPaise) {
    return res.status(400).json({
      error: 'Amount must be a positive number with at most 2 decimal places (max ₹1,00,000)',
    });
  }

  const cleanNote = typeof note === 'string' && note.trim() ? note.trim().slice(0, 255) : 'Wallet transfer';
  const requestHash = hashPayload({
    endpoint: 'transfer',
    recipientEmail: normalizedRecipient,
    amountPaise,
    note: cleanNote,
  });
  const client = await pool.connect();

  try {
    await client.query('BEGIN');

    const cached = await checkIdempotency(client, req.user.id, idempotencyKey, requestHash);
    if (cached) {
      await client.query('ROLLBACK');
      return res.status(cached.status).json(cached.body);
    }

    const lookupRes = await client.query(
      `SELECT w.id, w.user_id, u.email, u.name
       FROM wallets w
       JOIN users u ON u.id = w.user_id
       WHERE w.is_system = FALSE AND (w.user_id = $1 OR u.email = $2)`,
      [req.user.id, normalizedRecipient]
    );

    const senderInfo = lookupRes.rows.find((r) => r.user_id === req.user.id);
    const receiverInfo = lookupRes.rows.find((r) => r.email === normalizedRecipient);

    if (!senderInfo) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Sender wallet not found' });
    }
    if (!receiverInfo) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Recipient account not found' });
    }
    if (senderInfo.id === receiverInfo.id) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'Cannot transfer money to your own wallet' });
    }

    // Lock both wallets in fixed id order to prevent deadlocks
    const lockedRes = await client.query(
      `SELECT id, balance_paise, currency
       FROM wallets
       WHERE id = ANY($1::uuid[])
       ORDER BY id ASC
       FOR UPDATE`,
      [[senderInfo.id, receiverInfo.id]]
    );

    const senderWallet = lockedRes.rows.find((w) => w.id === senderInfo.id);
    if (BigInt(senderWallet.balance_paise) < BigInt(amountPaise)) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'Insufficient balance' });
    }

    const updatedSenderRes = await client.query(
      `UPDATE wallets
       SET balance_paise = balance_paise - $1, updated_at = NOW()
       WHERE id = $2
       RETURNING id, balance_paise, currency`,
      [amountPaise, senderInfo.id]
    );

    await client.query(
      `UPDATE wallets
       SET balance_paise = balance_paise + $1, updated_at = NOW()
       WHERE id = $2`,
      [amountPaise, receiverInfo.id]
    );

    const txId = uuidv4();
    const referenceId = uuidv4();
    const txRes = await client.query(
      `INSERT INTO transactions (id, reference_id, type, sender_wallet_id, receiver_wallet_id, amount_paise, note, status)
       VALUES ($1, $2, 'TRANSFER', $3, $4, $5, $6, 'COMPLETED')
       RETURNING id, reference_id, type, amount_paise, note, status, created_at`,
      [txId, referenceId, senderInfo.id, receiverInfo.id, amountPaise, cleanNote]
    );

    // Double-entry ledger: debit sender (-amountPaise) and credit receiver (+amountPaise)
    await client.query(
      `INSERT INTO ledger_entries (id, transaction_id, wallet_id, amount_paise)
       VALUES ($1, $2, $3, $4), ($5, $2, $6, $7)`,
      [uuidv4(), txId, senderInfo.id, -amountPaise, uuidv4(), receiverInfo.id, amountPaise]
    );

    const updatedSender = updatedSenderRes.rows[0];
    const tx = txRes.rows[0];
    const responseBody = {
      wallet: {
        id: updatedSender.id,
        balancePaise: Number(updatedSender.balance_paise),
        balance: paiseToRupees(updatedSender.balance_paise),
        currency: updatedSender.currency,
      },
      transaction: {
        id: tx.id,
        referenceId: tx.reference_id,
        type: tx.type,
        direction: 'DEBIT',
        amountPaise: Number(tx.amount_paise),
        amount: paiseToRupees(tx.amount_paise),
        note: tx.note,
        status: tx.status,
        counterparty: {
          name: receiverInfo.name,
          email: receiverInfo.email,
        },
        createdAt: tx.created_at,
      },
    };

    await saveIdempotency(client, req.user.id, idempotencyKey, 'transfer', requestHash, 201, responseBody);
    await client.query('COMMIT');

    return res.status(201).json(responseBody);
  } catch (err) {
    await client.query('ROLLBACK');
    return next(err);
  } finally {
    client.release();
  }
});

router.get('/transactions', async (req, res, next) => {
  const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 20, 1), 100);
  const offset = Math.max(parseInt(req.query.offset, 10) || 0, 0);

  try {
    const walletRes = await pool.query('SELECT id FROM wallets WHERE user_id = $1', [req.user.id]);
    if (walletRes.rowCount === 0) {
      return res.status(404).json({ error: 'Wallet not found' });
    }
    const walletId = walletRes.rows[0].id;

    const txRes = await pool.query(
      `SELECT
         t.id,
         t.reference_id,
         t.type,
         t.sender_wallet_id,
         t.receiver_wallet_id,
         t.amount_paise,
         t.note,
         t.status,
         t.created_at,
         su.name AS sender_name,
         su.email AS sender_email,
         ru.name AS receiver_name,
         ru.email AS receiver_email
       FROM transactions t
       JOIN wallets sw ON sw.id = t.sender_wallet_id
       JOIN users su ON su.id = sw.user_id
       JOIN wallets rw ON rw.id = t.receiver_wallet_id
       JOIN users ru ON ru.id = rw.user_id
       WHERE t.sender_wallet_id = $1 OR t.receiver_wallet_id = $1
       ORDER BY t.created_at DESC
       LIMIT $2 OFFSET $3`,
      [walletId, limit, offset]
    );

    const transactions = txRes.rows.map((row) => {
      const isDebit = row.sender_wallet_id === walletId;
      let counterparty = null;
      if (row.type === 'TRANSFER') {
        counterparty = isDebit
          ? { name: row.receiver_name, email: row.receiver_email }
          : { name: row.sender_name, email: row.sender_email };
      }

      return {
        id: row.id,
        referenceId: row.reference_id,
        type: row.type,
        direction: isDebit ? 'DEBIT' : 'CREDIT',
        amountPaise: Number(row.amount_paise),
        amount: paiseToRupees(row.amount_paise),
        note: row.note,
        status: row.status,
        counterparty,
        createdAt: row.created_at,
      };
    });

    return res.json({ transactions });
  } catch (err) {
    return next(err);
  }
});

module.exports = router;
