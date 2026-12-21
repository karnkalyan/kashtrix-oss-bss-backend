const express = require('express');
const { ServiceController } = require('../controllers/services.controller');
const isAuthenticated = require('../middlewares/isAuthenticated');
const checkPermission = require('../middlewares/checkPermission');
const checkAnyPermission = require('../middlewares/checkAnyPermission');

module.exports = (prisma) => {
  const router = express.Router();
  const serviceController = new ServiceController(prisma);

  router.use(isAuthenticated(prisma));

  const accountingResourcePattern = 'customers|items|sales-invoices|fintag|fintag-category|payment-modes|packages';
  const accountingRead = checkAnyPermission([
    'services_read',
    'nav_services_accounting',
    'nav_services_tshul',
    'nav_services_nepurix'
  ]);

  router.get('/active', accountingRead, serviceController.getActiveAccounting.bind(serviceController));
  router.get('/dashboard', accountingRead, serviceController.getAccountingDashboard.bind(serviceController));
  router.get('/customer/:customerId/profile', checkAnyPermission(['customer_read', 'customers_list', 'tab_customer_billing', 'services_read', 'nav_services_accounting', 'nav_services_nepurix', 'nav_services_tshul']), serviceController.getCustomerAccountingProfile.bind(serviceController));
  router.post('/customer/:customerId/sync', checkAnyPermission(['customer_update', 'services_manage']), serviceController.syncCustomerToAccountingProfile.bind(serviceController));
  router.post('/customers/revalidate', checkPermission('services_manage'), serviceController.revalidateAccountingCustomers.bind(serviceController));
  router.get(`/:resource(${accountingResourcePattern})`, accountingRead, serviceController.listAccountingResources.bind(serviceController));
  router.get(`/:resource(${accountingResourcePattern})/:id`, accountingRead, serviceController.getAccountingResource.bind(serviceController));
  router.post(`/:resource(${accountingResourcePattern})`, checkPermission('services_manage'), serviceController.createAccountingResource.bind(serviceController));
  router.put(`/:resource(${accountingResourcePattern})/:id`, checkPermission('services_manage'), serviceController.updateAccountingResource.bind(serviceController));
  router.delete(`/:resource(${accountingResourcePattern})/:id`, checkPermission('services_manage'), serviceController.deleteAccountingResource.bind(serviceController));

  router.get('/:provider/dashboard', accountingRead, serviceController.getAccountingDashboard.bind(serviceController));
  router.get('/:provider/:resource', accountingRead, serviceController.listAccountingResources.bind(serviceController));
  router.get('/:provider/:resource/:id', accountingRead, serviceController.getAccountingResource.bind(serviceController));
  router.post('/:provider/:resource', checkPermission('services_manage'), serviceController.createAccountingResource.bind(serviceController));
  router.put('/:provider/:resource/:id', checkPermission('services_manage'), serviceController.updateAccountingResource.bind(serviceController));
  router.delete('/:provider/:resource/:id', checkPermission('services_manage'), serviceController.deleteAccountingResource.bind(serviceController));

  return router;
};
