const express = require('express');
const isAuthenticated = require('../middlewares/isAuthenticated');
const checkAnyPermission = require('../middlewares/checkAnyPermission');
const {
  getMyWalletBalance,
  getWalletSummary,
  depositCompanyWallet,
  transferCompanyToOrganization,
  transferOrganizationToBranch,
  listWalletTransactions
} = require('../controllers/wallet.controller');

module.exports = (prisma) => {
  const router = express.Router();

  router.use((req, res, next) => {
    req.prisma = prisma;
    next();
  });

  router.use(isAuthenticated(prisma));

  // Always accessible to authenticated staff/admin/org/branch users for top navbar balance display
  router.get('/my-balance', getMyWalletBalance);

  router.get(
    '/summary',
    checkAnyPermission([
      'billing_read',
      'nav_finance_company_wallet',
      'nav_finance_org_wallet',
      'nav_finance_branch_wallet',
      'nav_finance_wallet_transactions'
    ]),
    getWalletSummary
  );

  router.post(
    '/company/deposit',
    checkAnyPermission(['nav_finance_company_wallet', 'billing_update']),
    depositCompanyWallet
  );

  router.post(
    '/transfer/organization',
    checkAnyPermission(['nav_finance_org_wallet', 'nav_finance_company_wallet', 'billing_update']),
    transferCompanyToOrganization
  );

  router.post(
    '/transfer/branch',
    checkAnyPermission(['nav_finance_branch_wallet', 'nav_finance_org_wallet', 'billing_update']),
    transferOrganizationToBranch
  );

  router.get(
    '/transactions',
    checkAnyPermission([
      'billing_read',
      'nav_finance_wallet_transactions',
      'nav_finance_company_wallet',
      'nav_finance_org_wallet',
      'nav_finance_branch_wallet'
    ]),
    listWalletTransactions
  );

  return router;
};
