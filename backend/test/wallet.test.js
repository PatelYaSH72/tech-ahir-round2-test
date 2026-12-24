const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const crypto = require('node:crypto');

const { app } = require('../src/server');
const pool = require('../src/db/pool');
const { initDb } = require('../src/db/init');

let server;
let baseUrl;

async function request(method, path, { token, idempotencyKey, body } = {}) {
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  if (idempotencyKey) headers['Idempotency-Key'] = idempotencyKey;

  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });

  const data = await res.json().catch(() => ({}));
  return { status: res.status, data };
}

test.before(async () => {
  await initDb();
  server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  baseUrl = `http://127.0.0.1:${port}`;
});

test.after(async () => {
  if (server) {
    await new Promise((resolve) => server.close(resolve));
  }
  await pool.end();
});

async function createTestUser(prefix) {
  const email = `${prefix}.${crypto.randomUUID().slice(0, 8)}@test.local`;
  const res = await request('POST', '/api/auth/register', {
    body: { name: `User ${prefix}`, email, password: 'password123' },
  });
  assert.equal(res.status, 201);
  return { email, token: res.data.token, userId: res.data.user.id };
}

test('1. Same request 10 times in parallel moves money once; reused key with different data returns 409', async () => {
  const alice = await createTestUser('idem');
  const key = crypto.randomUUID();

  const responses = await Promise.all(
    Array.from({ length: 10 }, () =>
      request('POST', '/api/wallet/deposit', {
        token: alice.token,
        idempotencyKey: key,
        body: { amount: 500, note: 'Idempotent deposit' },
      })
    )
  );

  for (const res of responses) {
    assert.equal(res.status, 201);
    assert.equal(res.data.wallet.balancePaise, 50000);
  }

  const txIds = new Set(responses.map((r) => r.data.transaction.id));
  assert.equal(txIds.size, 1);

  const walletRes = await request('GET', '/api/wallet', { token: alice.token });
  assert.equal(walletRes.data.wallet.balancePaise, 50000);

  // Reusing the same key with different payload must return 409 Conflict
  const conflictRes = await request('POST', '/api/wallet/deposit', {
    token: alice.token,
    idempotencyKey: key,
    body: { amount: 600, note: 'Idempotent deposit' },
  });
  assert.equal(conflictRes.status, 409);
});

test('2. 20 parallel payments above the balance never go negative', async () => {
  const sender = await createTestUser('sender');
  const receiver = await createTestUser('receiver');

  // Deposit ₹100.00 (10,000 paise)
  const depRes = await request('POST', '/api/wallet/deposit', {
    token: sender.token,
    idempotencyKey: crypto.randomUUID(),
    body: { amount: 100 },
  });
  assert.equal(depRes.status, 201);

  // Fire 20 parallel transfers of ₹30.00 each (total ₹600 > ₹100 balance)
  const results = await Promise.all(
    Array.from({ length: 20 }, () =>
      request('POST', '/api/wallet/transfer', {
        token: sender.token,
        idempotencyKey: crypto.randomUUID(),
        body: { recipientEmail: receiver.email, amount: 30 },
      })
    )
  );

  const successes = results.filter((r) => r.status === 201);
  const failures = results.filter((r) => r.status === 400);

  assert.equal(successes.length, 3);
  assert.equal(failures.length, 17);

  const senderWallet = await request('GET', '/api/wallet', { token: sender.token });
  const receiverWallet = await request('GET', '/api/wallet', { token: receiver.token });

  assert.equal(senderWallet.data.wallet.balancePaise, 1000); // ₹10.00 left
  assert.equal(receiverWallet.data.wallet.balancePaise, 9000); // ₹90.00 received
  assert.ok(senderWallet.data.wallet.balancePaise >= 0);
});

test('3. A pays B while B pays A: no deadlock', async () => {
  const userA = await createTestUser('deadlockA');
  const userB = await createTestUser('deadlockB');

  await Promise.all([
    request('POST', '/api/wallet/deposit', {
      token: userA.token,
      idempotencyKey: crypto.randomUUID(),
      body: { amount: 500 },
    }),
    request('POST', '/api/wallet/deposit', {
      token: userB.token,
      idempotencyKey: crypto.randomUUID(),
      body: { amount: 500 },
    }),
  ]);

  const ops = [];
  for (let i = 0; i < 10; i++) {
    ops.push(
      request('POST', '/api/wallet/transfer', {
        token: userA.token,
        idempotencyKey: crypto.randomUUID(),
        body: { recipientEmail: userB.email, amount: 10 },
      })
    );
    ops.push(
      request('POST', '/api/wallet/transfer', {
        token: userB.token,
        idempotencyKey: crypto.randomUUID(),
        body: { recipientEmail: userA.email, amount: 10 },
      })
    );
  }

  const results = await Promise.all(ops);
  for (const res of results) {
    assert.equal(res.status, 201);
  }

  const [walletA, walletB] = await Promise.all([
    request('GET', '/api/wallet', { token: userA.token }),
    request('GET', '/api/wallet', { token: userB.token }),
  ]);

  assert.equal(walletA.data.wallet.balancePaise, 50000);
  assert.equal(walletB.data.wallet.balancePaise, 50000);
});

test('4. All balances sum to zero and match the ledger', async () => {
  const walletSumRes = await pool.query('SELECT COALESCE(SUM(balance_paise), 0) AS total FROM wallets');
  assert.equal(Number(walletSumRes.rows[0].total), 0);

  const ledgerSumRes = await pool.query('SELECT COALESCE(SUM(amount_paise), 0) AS total FROM ledger_entries');
  assert.equal(Number(ledgerSumRes.rows[0].total), 0);

  const mismatchRes = await pool.query(`
    SELECT w.id, w.balance_paise, COALESCE(SUM(l.amount_paise), 0) AS ledger_total
    FROM wallets w
    LEFT JOIN ledger_entries l ON l.wallet_id = w.id
    GROUP BY w.id, w.balance_paise
    HAVING w.balance_paise <> COALESCE(SUM(l.amount_paise), 0)
  `);
  assert.equal(mismatchRes.rowCount, 0);

  // Every transaction's ledger entries must sum to zero
  const txMismatchRes = await pool.query(`
    SELECT transaction_id, SUM(amount_paise) AS net
    FROM ledger_entries
    GROUP BY transaction_id
    HAVING SUM(amount_paise) <> 0
  `);
  assert.equal(txMismatchRes.rowCount, 0);
});
