# Digital Wallet

A minimal, ACID-compliant **Digital Wallet** web application built for a timed assessment using **React (Vite)**, **Node.js / Express**, and **Neon PostgreSQL**.

## Features

- **Authentication:** Register and sign in using `bcryptjs` password hashing and JWT bearer tokens.
- **INR Wallet & Paise Precision:** Balances and amounts are stored in PostgreSQL as `BIGINT` paise (`1 INR = 100 paise`) with a ₹1,00,000.00 (`10,000,000` paise) single-transaction limit.
- **Double-Entry Ledger:** Every deposit and transfer writes a debit entry and a credit entry in `ledger_entries` that sum to `0`, using a system `BANK` wallet as the funding source for deposits.
- **Idempotency:** `POST /api/wallet/deposit` and `POST /api/wallet/transfer` require an `Idempotency-Key` header, persisted in `idempotency_keys` within the same database transaction.
- **Transaction History:** View recent deposits and peer-to-peer transfers with counterparty details.

## Tech Stack

- **Frontend:** React 18 (Vite), `react-router-dom`, `axios`, standard CSS
- **Backend:** Node.js, Express 4, `pg`, `bcryptjs`, `jsonwebtoken`, `uuid`, `dotenv`, `cors`
- **Database:** Neon PostgreSQL (`ssl: true`)
- **Testing:** Node.js built-in test runner (`node --test`)

## Folder Structure

```text
.
├── backend/
│   ├── src/
│   │   ├── db/
│   │   │   ├── init.js          # Schema + system BANK wallet initializer
│   │   │   ├── pool.js          # Neon PostgreSQL connection pool
│   │   │   └── schema.sql       # DDL for users, wallets, transactions, ledger_entries, idempotency_keys
│   │   ├── middleware/
│   │   │   └── auth.js          # JWT bearer token verification
│   │   ├── routes/
│   │   │   ├── auth.js          # /api/auth/*
│   │   │   └── wallet.js        # /api/wallet/*
│   │   ├── utils/
│   │   │   └── money.js         # Rupee-to-paise parsing & validation
│   │   └── server.js            # Express app entrypoint
│   ├── test/
│   │   └── wallet.test.js       # Concurrency, idempotency, and ledger tests
│   ├── .env.example
│   └── package.json
├── frontend/
│   ├── src/
│   │   ├── api/client.js        # Axios client with JWT interceptor
│   │   ├── components/ProtectedRoute.jsx
│   │   ├── context/AuthContext.jsx
│   │   ├── pages/
│   │   │   ├── Dashboard.jsx    # Balance, deposit, transfer (with Idempotency-Key), history
│   │   │   ├── Login.jsx
│   │   │   └── Register.jsx
│   │   ├── App.jsx
│   │   ├── index.css
│   │   └── main.jsx
│   ├── .env.example
│   └── package.json
└── README.md
```

## Setup

### 1. Neon PostgreSQL

Create a project on [Neon](https://neon.tech) and copy the connection string (`postgresql://...@...neon.tech/...?sslmode=require`).

### 2. Environment Variables

Copy the `.env.example` files and fill in your values:

- **`backend/.env.example`**:
  ```env
  PORT=5000
  DATABASE_URL=postgresql://username:password@your-neon-host.neon.tech/neondb?sslmode=require
  JWT_SECRET=your_super_secret_jwt_key_here
  JWT_EXPIRES_IN=1d
  CLIENT_URL=http://localhost:5173
  ```
- **`frontend/.env.example`**:
  ```env
  VITE_API_URL=http://localhost:5000/api
  ```

### 3. Install, Initialize Database, and Run

```bash
# Backend
cd backend
cp .env.example .env
npm install
npm run db:init
npm run dev

# Frontend (in a separate terminal)
cd frontend
cp .env.example .env
npm install
npm run dev
```

- Backend API: `http://localhost:5000`
- Frontend App: `http://localhost:5173`

### 4. Test & Build

```bash
# Run backend concurrency & ledger tests (requires reachable Neon DATABASE_URL)
cd backend
npm test

# Build frontend production bundle
cd frontend
npm run build
```

## API Reference

| Method | Endpoint | Auth | Required Headers | Description |
| --- | --- | --- | --- | --- |
| `GET` | `/api/health` | No | — | Service health check |
| `POST` | `/api/auth/register` | No | — | Create user and INR wallet (`0` paise) |
| `POST` | `/api/auth/login` | No | — | Authenticate user and return JWT |
| `GET` | `/api/auth/me` | Bearer JWT | — | Return current user profile |
| `GET` | `/api/wallet` | Bearer JWT | — | Return wallet balance (`balancePaise`, `balance`) |
| `POST` | `/api/wallet/deposit` | Bearer JWT | `Idempotency-Key` | Add funds from system `BANK` wallet |
| `POST` | `/api/wallet/transfer` | Bearer JWT | `Idempotency-Key` | P2P transfer by `recipientEmail` |
| `GET` | `/api/wallet/transactions` | Bearer JWT | — | Recent deposits and transfers (`limit`, `offset`) |

## How Duplicates, Negative Balances, and Concurrency Are Handled

- **Duplicate Requests (Idempotency):** Both `POST /api/wallet/deposit` and `POST /api/wallet/transfer` require an `Idempotency-Key` header. Inside the database transaction, `pg_advisory_xact_lock(hashtext(userId || ':' || key))` serializes concurrent retries for the same key. If the key exists with the same SHA-256 request hash, the stored response is returned without moving money; if reused with different parameters, `409 Conflict` is returned. The frontend disables submit buttons while in flight and reuses the same key on retry until the request succeeds or inputs change.
- **Negative Balances:** Non-system wallets are protected by both an explicit balance check (`BigInt(balance_paise) < BigInt(amountPaise)`) inside the transaction and a PostgreSQL constraint (`CHECK (is_system = TRUE OR balance_paise >= 0)`). Only the system `BANK` wallet (`is_system = TRUE`) may go negative.
- **Concurrency & Deadlock Prevention:** Each money movement uses a single `pg` client inside `BEGIN ... COMMIT` and locks both involved wallets using `SELECT ... FROM wallets WHERE id = ANY($1::uuid[]) ORDER BY id ASC FOR UPDATE`. Locking in deterministic `id` order prevents deadlocks when two users pay each other simultaneously.
- **Zero-Sum Ledger Integrity:** Every deposit and transfer inserts a matching `-amount_paise` debit and `+amount_paise` credit into `ledger_entries` within the same transaction, ensuring all wallet balances sum to `0` and match the ledger.

## Design Note: Scaling to 10M Users & 2,000 Payments/Sec Peak *(Proposed Design — Not Implemented)*

- **Database Sharding & Connection Pooling:** Partition `wallets`, `transactions`, and `ledger_entries` across PostgreSQL shards by `wallet_id` hash, fronted by PgBouncer in transaction-pooling mode so 2,000+ concurrent writes/sec do not exhaust database connections.
- **Cross-Shard Transfers via Outbox & Saga:** Keep intra-shard transfers as single-DB `FOR UPDATE` transactions in deterministic `id` order, and coordinate cross-shard transfers using an outbox table + Saga state machine with compensating entries.
- **CQRS & Read Replicas:** Route `GET /api/wallet` and `GET /api/wallet/transactions` to read replicas, and cache hot wallet balances in Redis with write-through invalidation to isolate read traffic from primary write IOPS.
- **Time-Partitioned Append-Only Ledger:** Range-partition `transactions` and `ledger_entries` by `created_at` (weekly/monthly) to keep active B-tree indexes in memory and archive older partitions to cold storage.
- **Stateless API Tier & Rate Limiting:** Scale stateless Node.js API instances horizontally behind an L7 load balancer with Redis-backed token-bucket rate limiting at the API gateway to absorb traffic spikes and protect hot wallets.
- **Async Side-Effects & Observability:** Offload non-critical tasks (audit exports, fraud scoring, analytics) to Kafka via transactional outbox, and monitor p99 transfer latency, lock wait time, and replication lag.

## Known Limitations

- **No External Payment Gateway:** `POST /api/wallet/deposit` credits the user wallet directly from the internal `BANK` wallet without real bank/UPI/card settlement.
- **Single Currency:** Only `INR` (stored as paise) is supported.
- **No Key Expiration Job:** `idempotency_keys` rows are retained indefinitely; a scheduled cleanup/TTL job would be needed in production.
- **Single-Node PostgreSQL:** Current implementation targets a single Neon PostgreSQL database without sharding or read replicas.
