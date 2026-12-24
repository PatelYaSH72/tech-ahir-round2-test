require('dotenv').config();
const fs = require('fs');
const path = require('path');
const pool = require('./pool');

const BANK_USER_ID = '00000000-0000-0000-0000-000000000000';
const BANK_WALLET_ID = '00000000-0000-0000-0000-000000000001';

async function initDb() {
  const schemaPath = path.join(__dirname, 'schema.sql');
  const sql = fs.readFileSync(schemaPath, 'utf8');
  await pool.query(sql);

  // Ensure the system BANK user and wallet exist for double-entry deposits
  await pool.query(
    `INSERT INTO users (id, name, email, password_hash)
     VALUES ($1, 'System Bank', 'bank@system.internal', 'SYSTEM_ACCOUNT_NO_LOGIN')
     ON CONFLICT (id) DO NOTHING`,
    [BANK_USER_ID]
  );

  await pool.query(
    `INSERT INTO wallets (id, user_id, balance_paise, is_system, currency)
     VALUES ($1, $2, 0, TRUE, 'INR')
     ON CONFLICT (id) DO NOTHING`,
    [BANK_WALLET_ID, BANK_USER_ID]
  );
}

if (require.main === module) {
  initDb()
    .then(() => {
      console.log('Database schema initialized successfully.');
      process.exit(0);
    })
    .catch((err) => {
      console.error('Failed to initialize database schema:', err);
      process.exit(1);
    });
}

module.exports = { initDb, BANK_USER_ID, BANK_WALLET_ID };
