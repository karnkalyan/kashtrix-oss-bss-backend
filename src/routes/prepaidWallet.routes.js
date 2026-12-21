const express = require('express');
const isAuthenticated = require('../middlewares/isAuthenticated');
const checkAnyPermission = require('../middlewares/checkAnyPermission');
const {
  getWallet,
  addFunds,
  deductFunds,
  getTransactions,
  reverseTransaction,
} = require('../controllers/prepaidWallet.controller');

module.exports = (prisma) => {
  const router = express.Router();
  router.use((req, res, next) => {
    req.prisma = prisma;
    next();
  });
  router.use(isAuthenticated(prisma));

  router.get('/', checkAnyPermission(['wallet_view', 'billing_read', 'nav_finance_company_wallet']), getWallet);
  router.post('/add-funds', checkAnyPermission(['wallet_topup', 'billing_update', 'nav_finance_company_wallet']), addFunds);
  router.post('/deduct-funds', checkAnyPermission(['wallet_debit', 'billing_update', 'nav_finance_company_wallet']), deductFunds);
  router.get('/transactions', checkAnyPermission(['wallet_view', 'billing_read', 'nav_finance_wallet_transactions']), getTransactions);
  router.post('/transactions/:transactionId/reverse', checkAnyPermission(['wallet_adjust', 'billing_update', 'nav_finance_company_wallet']), reverseTransaction);

  return router;
};
