const { ensureFinanceSchemaOnce } = require('../utils/ensureFinanceSchema');
const { logAudit } = require('../utils/auditLogger');

const DEFAULT_WALLET_PAYMENT_METHODS = [
  { code: 'CASH', name: 'Cash' },
  { code: 'BANK_TRANSFER', name: 'Bank Transfer' },
  { code: 'CHEQUE', name: 'Cheque' },
  { code: 'ESEWA', name: 'eSewa' },
  { code: 'KHALTI', name: 'Khalti' },
  { code: 'CONNECTIPS', name: 'connectIPS' },
  { code: 'FONEPAY', name: 'Fonepay' },
  { code: 'INTERNAL_TRANSFER', name: 'Internal Wallet Transfer' }
];

function isAdminOrFinanceGlobal(req) {
  if (req.user?.isPlatformSuperAdmin) return true;
  // Branch or Organization scoped users MUST NEVER access Company Main Account details
  if (req.branchId) return false;
  const role = String(req.user?.role || '').trim().toLowerCase();
  if (!role || role === 'customer' || role.includes('branch')) return false;

  const perms = Array.isArray(req.user?.permissions) ? req.user.permissions : [];
  if (
    role === 'administrator' ||
    role === 'admin' ||
    role === 'super admin' ||
    role === 'superadmin' ||
    role === 'isp_admin' ||
    role === 'isp admin' ||
    role === 'global manager' ||
    role === 'global finance' ||
    role === 'finance' ||
    role === 'account' ||
    role === 'accounts' ||
    role === 'accountant'
  ) {
    return true;
  }
  return perms.includes('nav_finance_company_wallet');
}

function roundMoney(val) {
  return Math.round(Number(val || 0) * 100) / 100;
}

async function getUserBranchScopeIds(prisma, req) {
  if (!req.branchId) return null; // Global access
  const ispId = Number(req.ispId);
  const directIds = new Set();
  if (req.user?.branchId) directIds.add(Number(req.user.branchId));
  if (req.selectedBranchId) directIds.add(Number(req.selectedBranchId));
  if (Array.isArray(req.user?.userBranches)) {
    req.user.userBranches.forEach((ub) => {
      if (ub?.branchId) directIds.add(Number(ub.branchId));
    });
  }
  const allBranches = await prisma.branch.findMany({
    where: { ispId, isDeleted: false },
    select: { id: true, parentId: true }
  });
  const allowed = new Set(directIds);
  let changed = true;
  while (changed) {
    changed = false;
    for (const b of allBranches) {
      if (b.parentId && allowed.has(b.parentId) && !allowed.has(b.id)) {
        allowed.add(b.id);
        changed = true;
      }
    }
  }
  return allowed;
}

/**
 * GET /wallet/summary
 * Returns Company Main Account balance, Organization wallets, Sub-Branch wallets, and payment methods.
 */
async function getWalletSummary(req, res, next) {
  const prisma = req.prisma;
  const ispId = Number(req.ispId);

  try {
    await ensureFinanceSchemaOnce(prisma);
    const isGlobal = !req.branchId;
    const allowedBranchIds = await getUserBranchScopeIds(prisma, req);

    const allowedIdsArr = allowedBranchIds
      ? Array.from(allowedBranchIds).map(Number).filter((n) => Number.isFinite(n) && n > 0)
      : null;

    const aggPromise = allowedIdsArr
      ? (allowedIdsArr.length === 0
          ? Promise.resolve([])
          : prisma.$queryRawUnsafe(
              `SELECT "transactionType", COALESCE(SUM(amount), 0) AS "totalAmount", COUNT(*) AS "txCount"
               FROM "wallet_transactions"
               WHERE "ispId" = $1
                 AND ("fromBranchId" = ANY($2::int[]) OR "toBranchId" = ANY($2::int[]))
               GROUP BY "transactionType"`,
              ispId,
              allowedIdsArr
            ).catch(() => []))
      : prisma.$queryRawUnsafe(
          `SELECT "transactionType", COALESCE(SUM(amount), 0) AS "totalAmount", COUNT(*) AS "txCount"
           FROM "wallet_transactions"
           WHERE "ispId" = $1
           GROUP BY "transactionType"`,
          ispId
        ).catch(() => []);

    const [ispRow, branchRows, paymentMethodRows, aggRows] = await Promise.all([
      prisma.iSP.findUnique({
        where: { id: ispId },
        select: { id: true, companyName: true, walletBalance: true }
      }).catch(() => null),
      prisma.branch.findMany({
        where: { ispId, isDeleted: false },
        select: {
          id: true,
          name: true,
          code: true,
          parentId: true,
          walletBalance: true,
          isActive: true,
          invoiceNumberRequired: true
        },
        orderBy: { name: 'asc' }
      }),
      prisma.billingPaymentMethod.findMany({
        where: { ispId, isEnabled: true },
        select: { id: true, code: true, name: true },
        orderBy: { name: 'asc' }
      }).catch(() => []),
      aggPromise
    ]);

    const company = ispRow || { id: ispId, companyName: 'Company', walletBalance: 0 };
    const allBranches = (Array.isArray(branchRows) ? branchRows : []).map((b) => ({
      id: Number(b.id),
      name: b.name,
      code: b.code,
      parentId: b.parentId ? Number(b.parentId) : null,
      walletBalance: roundMoney(b.walletBalance),
      isActive: Boolean(b.isActive),
      invoiceNumberRequired: b.invoiceNumberRequired !== 0 && b.invoiceNumberRequired !== false
    }));

    const branchById = new Map(allBranches.map((b) => [b.id, b]));
    const visibleBranches = allowedBranchIds
      ? allBranches.filter((b) => allowedBranchIds.has(b.id))
      : allBranches;

    const organizations = visibleBranches
      .filter((b) => !b.parentId)
      .map((org) => {
        const subBranches = visibleBranches.filter((b) => b.parentId === org.id);
        const subBranchesBalance = roundMoney(subBranches.reduce((s, sb) => s + sb.walletBalance, 0));
        return {
          ...org,
          subBranchCount: subBranches.length,
          subBranchesBalance,
          subBranches
        };
      });

    const subBranches = visibleBranches
      .filter((b) => Boolean(b.parentId))
      .map((sb) => {
        const parent = branchById.get(sb.parentId);
        return {
          ...sb,
          parentName: parent?.name || `Organization #${sb.parentId}`,
          parentBalance: roundMoney(parent?.walletBalance || 0)
        };
      });

    const statsByType = {};
    for (const row of Array.isArray(aggRows) ? aggRows : []) {
      statsByType[row.transactionType] = {
        totalAmount: roundMoney(row.totalAmount),
        count: Number(row.txCount || 0)
      };
    }

    const totalOrganizationBalance = roundMoney(organizations.reduce((s, o) => s + o.walletBalance, 0));
    const totalSubBranchBalance = roundMoney(subBranches.reduce((s, b) => s + b.walletBalance, 0));

    // Merge ISP configured payment methods with standard wallet transfer methods
    const methodMap = new Map();
    DEFAULT_WALLET_PAYMENT_METHODS.forEach((m) => methodMap.set(m.code, m));
    paymentMethodRows.forEach((m) => {
      const code = String(m.code || '').toUpperCase();
      if (code) methodMap.set(code, { code, name: m.name });
    });

    const canSeeCompany = isAdminOrFinanceGlobal(req);

    return res.json({
      success: true,
      data: {
        isGlobal,
        canManageCompanyWallet: canSeeCompany,
        company: canSeeCompany
          ? {
              id: Number(company.id),
              name: company.companyName,
              walletBalance: roundMoney(company.walletBalance)
            }
          : null,
        totals: {
          companyBalance: canSeeCompany ? roundMoney(company.walletBalance) : null,
          totalOrganizationBalance,
          totalSubBranchBalance,
          totalCompanyDeposited: canSeeCompany ? (statsByType.COMPANY_DEPOSIT?.totalAmount || 0) : null,
          totalAllocatedToOrgs: canSeeCompany ? (statsByType.COMPANY_TO_ORG?.totalAmount || 0) : null,
          totalTransferredToBranches: statsByType.ORG_TO_BRANCH?.totalAmount || 0
        },
        organizations,
        subBranches,
        paymentMethods: Array.from(methodMap.values())
      }
    });
  } catch (err) {
    return next(err);
  }
}

/**
 * POST /wallet/company/deposit
 * Add capital to the Company Main Account (Admin / Finance global users only).
 */
async function depositCompanyWallet(req, res, next) {
  const prisma = req.prisma;
  const ispId = Number(req.ispId);
  const { amount, paymentMethod = 'BANK_TRANSFER', referenceNumber = null, notes = null } = req.body || {};

  try {
    await ensureFinanceSchemaOnce(prisma);
    if (!isAdminOrFinanceGlobal(req)) {
      return res.status(403).json({ error: 'Only Company Admin or Finance users can add funds to the Company Main Account.' });
    }

    const parsedAmount = roundMoney(amount);
    if (isNaN(parsedAmount) || parsedAmount <= 0) {
      return res.status(400).json({ error: 'Deposit amount must be greater than 0.' });
    }

    const methodCode = String(paymentMethod || 'BANK_TRANSFER').trim().toUpperCase().slice(0, 60);
    const refStr = referenceNumber ? String(referenceNumber).trim().slice(0, 120) : null;
    const notesStr = notes ? String(notes).trim() : null;
    const performerName = req.user?.name || req.user?.email || `User #${req.user?.id || 0}`;

    const result = await prisma.$transaction(async (tx) => {
      const ispRows = await tx.$queryRawUnsafe(
        'SELECT id, "companyName", "walletBalance" FROM "ISP" WHERE id = $1 FOR UPDATE',
        ispId
      );
      const isp = ispRows?.[0];
      if (!isp) throw Object.assign(new Error('Company ISP record not found'), { statusCode: 404 });

      const balanceBefore = roundMoney(isp.walletBalance);
      const balanceAfter = roundMoney(balanceBefore + parsedAmount);

      await tx.$executeRawUnsafe(
        'UPDATE "ISP" SET "walletBalance" = $1 WHERE id = $2',
        balanceAfter,
        ispId
      );

      await tx.$executeRawUnsafe(
        `INSERT INTO "wallet_transactions"
          ("ispId", "transactionType", "fromEntityType", "fromBranchId", "toEntityType", "toBranchId", amount, "paymentMethod", "referenceNumber", notes, "fromBalanceBefore", "fromBalanceAfter", "toBalanceBefore", "toBalanceAfter", "performedById", "performedByName", "createdAt")
         VALUES ($1, 'COMPANY_DEPOSIT', 'EXTERNAL', NULL, 'COMPANY', NULL, $2, $3, $4, $5, NULL, NULL, $6, $7, $8, $9, NOW())`,
        ispId,
        parsedAmount,
        methodCode,
        refStr,
        notesStr,
        balanceBefore,
        balanceAfter,
        req.user?.id || null,
        performerName
      );

      return { companyName: isp.companyName, balanceBefore, balanceAfter, amount: parsedAmount };
    });

    await logAudit(prisma, req.user?.id, 'WALLET_COMPANY_DEPOSIT', {
      amount: parsedAmount,
      paymentMethod: methodCode,
      referenceNumber: refStr,
      notes: notesStr,
      balanceAfter: result.balanceAfter
    }, req).catch(() => {});

    return res.status(201).json({
      success: true,
      message: `Added NPR ${parsedAmount.toLocaleString()} to Company Main Account.`,
      data: result
    });
  } catch (err) {
    if (err.statusCode) return res.status(err.statusCode).json({ error: err.message });
    return next(err);
  }
}

/**
 * POST /wallet/transfer/organization
 * Allocate funds from Company Main Account -> Parent Organization.
 * Strictly validates that Company Main Account has sufficient balance and deducts from it.
 */
async function transferCompanyToOrganization(req, res, next) {
  const prisma = req.prisma;
  const ispId = Number(req.ispId);
  const { organizationId, amount, paymentMethod = 'INTERNAL_TRANSFER', referenceNumber = null, notes = null } = req.body || {};

  try {
    await ensureFinanceSchemaOnce(prisma);
    if (!isAdminOrFinanceGlobal(req)) {
      return res.status(403).json({ error: 'Only Company Admin or Finance users can allocate funds to Organizations.' });
    }

    const orgId = Number(organizationId);
    const parsedAmount = roundMoney(amount);
    if (isNaN(orgId) || orgId <= 0) {
      return res.status(400).json({ error: 'Valid target Organization is required.' });
    }
    if (isNaN(parsedAmount) || parsedAmount <= 0) {
      return res.status(400).json({ error: 'Transfer amount must be greater than 0.' });
    }

    const methodCode = String(paymentMethod || 'INTERNAL_TRANSFER').trim().toUpperCase().slice(0, 60);
    const refStr = referenceNumber ? String(referenceNumber).trim().slice(0, 120) : null;
    const notesStr = notes ? String(notes).trim() : null;
    const performerName = req.user?.name || req.user?.email || `User #${req.user?.id || 0}`;

    const result = await prisma.$transaction(async (tx) => {
      const ispRows = await tx.$queryRawUnsafe(
        'SELECT id, "companyName", "walletBalance" FROM "ISP" WHERE id = $1 FOR UPDATE',
        ispId
      );
      const isp = ispRows?.[0];
      if (!isp) throw Object.assign(new Error('Company account not found'), { statusCode: 404 });

      const orgRows = await tx.$queryRawUnsafe(
        'SELECT id, name, "parentId", "walletBalance" FROM "branches" WHERE id = $1 AND "ispId" = $2 AND "isDeleted" = FALSE FOR UPDATE',
        orgId,
        ispId
      );
      const org = orgRows?.[0];
      if (!org) throw Object.assign(new Error('Target organization not found'), { statusCode: 404 });
      if (org.parentId) {
        throw Object.assign(
          new Error(`"${org.name}" is a sub-branch, not a parent Organization. Use Branch Transfer to fund sub-branches from their parent organization.`),
          { statusCode: 400 }
        );
      }

      const companyBefore = roundMoney(isp.walletBalance);
      if (companyBefore < parsedAmount) {
        throw Object.assign(
          new Error(`Insufficient Company Main Account balance. Available: NPR ${companyBefore.toLocaleString()}, Requested: NPR ${parsedAmount.toLocaleString()}.`),
          { statusCode: 400 }
        );
      }

      const companyAfter = roundMoney(companyBefore - parsedAmount);
      const orgBefore = roundMoney(org.walletBalance);
      const orgAfter = roundMoney(orgBefore + parsedAmount);

      await tx.$executeRawUnsafe('UPDATE "ISP" SET "walletBalance" = $1 WHERE id = $2', companyAfter, ispId);
      await tx.$executeRawUnsafe('UPDATE "branches" SET "walletBalance" = $1 WHERE id = $2', orgAfter, orgId);

      await tx.$executeRawUnsafe(
        `INSERT INTO "wallet_transactions"
          ("ispId", "transactionType", "fromEntityType", "fromBranchId", "toEntityType", "toBranchId", amount, "paymentMethod", "referenceNumber", notes, "fromBalanceBefore", "fromBalanceAfter", "toBalanceBefore", "toBalanceAfter", "performedById", "performedByName", "createdAt")
         VALUES ($1, 'COMPANY_TO_ORG', 'COMPANY', NULL, 'ORGANIZATION', $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, NOW())`,
        ispId,
        orgId,
        parsedAmount,
        methodCode,
        refStr,
        notesStr,
        companyBefore,
        companyAfter,
        orgBefore,
        orgAfter,
        req.user?.id || null,
        performerName
      );

      return {
        organizationId: orgId,
        organizationName: org.name,
        amount: parsedAmount,
        companyBalanceBefore: companyBefore,
        companyBalanceAfter: companyAfter,
        organizationBalanceBefore: orgBefore,
        organizationBalanceAfter: orgAfter
      };
    });

    await logAudit(prisma, req.user?.id, 'WALLET_COMPANY_TO_ORG', {
      organizationId: orgId,
      organizationName: result.organizationName,
      amount: parsedAmount,
      paymentMethod: methodCode,
      referenceNumber: refStr,
      notes: notesStr
    }, req).catch(() => {});

    return res.status(201).json({
      success: true,
      message: `Allocated NPR ${parsedAmount.toLocaleString()} from Company Main Account to ${result.organizationName}.`,
      data: result
    });
  } catch (err) {
    if (err.statusCode) return res.status(err.statusCode).json({ error: err.message });
    return next(err);
  }
}

/**
 * POST /wallet/transfer/branch
 * Transfer funds from Parent Organization -> Sub-Branch.
 * Can be called by the Parent Organization user OR directly by Admin / Account Finance user.
 * ALWAYS validates & deducts from the sub-branch's PARENT Organization wallet (NEVER from Company Main Account).
 */
async function transferOrganizationToBranch(req, res, next) {
  const prisma = req.prisma;
  const ispId = Number(req.ispId);
  const { branchId, amount, paymentMethod = 'INTERNAL_TRANSFER', referenceNumber = null, notes = null } = req.body || {};

  try {
    await ensureFinanceSchemaOnce(prisma);

    const targetBranchId = Number(branchId);
    const parsedAmount = roundMoney(amount);
    if (isNaN(targetBranchId) || targetBranchId <= 0) {
      return res.status(400).json({ error: 'Valid target sub-branch is required.' });
    }
    if (isNaN(parsedAmount) || parsedAmount <= 0) {
      return res.status(400).json({ error: 'Transfer amount must be greater than 0.' });
    }

    const allowedBranchIds = await getUserBranchScopeIds(prisma, req);
    if (allowedBranchIds && !allowedBranchIds.has(targetBranchId)) {
      return res.status(403).json({ error: 'You do not have permission to transfer funds to this branch.' });
    }

    const methodCode = String(paymentMethod || 'INTERNAL_TRANSFER').trim().toUpperCase().slice(0, 60);
    const refStr = referenceNumber ? String(referenceNumber).trim().slice(0, 120) : null;
    const notesStr = notes ? String(notes).trim() : null;
    const performerName = req.user?.name || req.user?.email || `User #${req.user?.id || 0}`;

    const result = await prisma.$transaction(async (tx) => {
      const subRows = await tx.$queryRawUnsafe(
        'SELECT id, name, "parentId", "walletBalance" FROM "branches" WHERE id = $1 AND "ispId" = $2 AND "isDeleted" = FALSE FOR UPDATE',
        targetBranchId,
        ispId
      );
      const subBranch = subRows?.[0];
      if (!subBranch) throw Object.assign(new Error('Target branch not found'), { statusCode: 404 });
      if (!subBranch.parentId) {
        throw Object.assign(
          new Error(`"${subBranch.name}" is a top-level Organization. Allocate funds to it from the Company Main Account instead.`),
          { statusCode: 400 }
        );
      }

      const parentOrgId = Number(subBranch.parentId);
      if (allowedBranchIds && !allowedBranchIds.has(parentOrgId)) {
        throw Object.assign(
          new Error('You must belong to the parent organization (or be a Global Admin/Finance user) to transfer funds to this sub-branch.'),
          { statusCode: 403 }
        );
      }

      const parentRows = await tx.$queryRawUnsafe(
        'SELECT id, name, "walletBalance" FROM "branches" WHERE id = $1 AND "ispId" = $2 AND "isDeleted" = FALSE FOR UPDATE',
        parentOrgId,
        ispId
      );
      const parentOrg = parentRows?.[0];
      if (!parentOrg) throw Object.assign(new Error('Parent organization not found'), { statusCode: 404 });

      // STRICT RULE: Validate against parent organization balance (NOT company main account!)
      const parentBefore = roundMoney(parentOrg.walletBalance);
      if (parentBefore < parsedAmount) {
        throw Object.assign(
          new Error(`Insufficient balance in parent organization "${parentOrg.name}". Available: NPR ${parentBefore.toLocaleString()}, Requested: NPR ${parsedAmount.toLocaleString()}.`),
          { statusCode: 400 }
        );
      }

      const parentAfter = roundMoney(parentBefore - parsedAmount);
      const subBefore = roundMoney(subBranch.walletBalance);
      const subAfter = roundMoney(subBefore + parsedAmount);

      await tx.$executeRawUnsafe('UPDATE "branches" SET "walletBalance" = $1 WHERE id = $2', parentAfter, parentOrgId);
      await tx.$executeRawUnsafe('UPDATE "branches" SET "walletBalance" = $1 WHERE id = $2', subAfter, targetBranchId);

      await tx.$executeRawUnsafe(
        `INSERT INTO "wallet_transactions"
          ("ispId", "transactionType", "fromEntityType", "fromBranchId", "toEntityType", "toBranchId", amount, "paymentMethod", "referenceNumber", notes, "fromBalanceBefore", "fromBalanceAfter", "toBalanceBefore", "toBalanceAfter", "performedById", "performedByName", "createdAt")
         VALUES ($1, 'ORG_TO_BRANCH', 'ORGANIZATION', $2, 'BRANCH', $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, NOW())`,
        ispId,
        parentOrgId,
        targetBranchId,
        parsedAmount,
        methodCode,
        refStr,
        notesStr,
        parentBefore,
        parentAfter,
        subBefore,
        subAfter,
        req.user?.id || null,
        performerName
      );

      return {
        parentOrganizationId: parentOrgId,
        parentOrganizationName: parentOrg.name,
        branchId: targetBranchId,
        branchName: subBranch.name,
        amount: parsedAmount,
        parentBalanceBefore: parentBefore,
        parentBalanceAfter: parentAfter,
        branchBalanceBefore: subBefore,
        branchBalanceAfter: subAfter
      };
    });

    await logAudit(prisma, req.user?.id, 'WALLET_ORG_TO_BRANCH', {
      parentOrganizationId: result.parentOrganizationId,
      parentOrganizationName: result.parentOrganizationName,
      branchId: targetBranchId,
      branchName: result.branchName,
      amount: parsedAmount,
      paymentMethod: methodCode,
      referenceNumber: refStr,
      notes: notesStr
    }, req).catch(() => {});

    return res.status(201).json({
      success: true,
      message: `Transferred NPR ${parsedAmount.toLocaleString()} from ${result.parentOrganizationName} to ${result.branchName}.`,
      data: result
    });
  } catch (err) {
    if (err.statusCode) return res.status(err.statusCode).json({ error: err.message });
    return next(err);
  }
}

/**
 * GET /wallet/transactions
 * Filterable, paginated ledger of all wallet deposits and transfers.
 */
async function listWalletTransactions(req, res, next) {
  const prisma = req.prisma;
  const ispId = Number(req.ispId);

  try {
    await ensureFinanceSchemaOnce(prisma);
    const allowedBranchIds = await getUserBranchScopeIds(prisma, req);
    const type = String(req.query.type || 'all').trim().toUpperCase();
    const paymentMethod = String(req.query.paymentMethod || 'all').trim().toUpperCase();
    const branchIdFilter = req.query.branchId && req.query.branchId !== 'all' ? Number(req.query.branchId) : null;
    const orgIdFilter = req.query.organizationId && req.query.organizationId !== 'all' ? Number(req.query.organizationId) : null;
    const search = String(req.query.search || '').trim().toLowerCase();
    const fromDate = req.query.from ? new Date(req.query.from) : null;
    const toDate = req.query.to ? new Date(req.query.to) : null;
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = Math.min(200, Math.max(10, parseInt(req.query.limit, 10) || 25));

    const [branches, rawTx] = await Promise.all([
      prisma.branch.findMany({
        where: { ispId, isDeleted: false },
        select: { id: true, name: true, code: true, parentId: true }
      }),
      prisma.$queryRawUnsafe(
        'SELECT * FROM "wallet_transactions" WHERE "ispId" = $1 ORDER BY "createdAt" DESC, id DESC LIMIT 2000',
        ispId
      )
    ]);

    const branchById = new Map(branches.map((b) => [b.id, b]));
    const childIdsByOrg = new Map();
    for (const b of branches) {
      if (b.parentId) {
        if (!childIdsByOrg.has(b.parentId)) childIdsByOrg.set(b.parentId, new Set());
        childIdsByOrg.get(b.parentId).add(b.id);
      }
    }

    const canSeeCompany = isAdminOrFinanceGlobal(req);

    const enriched = (Array.isArray(rawTx) ? rawTx : []).map((tx) => {
      const fromBranch = tx.fromBranchId ? branchById.get(Number(tx.fromBranchId)) : null;
      const toBranch = tx.toBranchId ? branchById.get(Number(tx.toBranchId)) : null;
      const isFromCompany = tx.fromEntityType === 'COMPANY';
      return {
        id: Number(tx.id),
        transactionType: tx.transactionType,
        fromEntityType: tx.fromEntityType,
        fromBranchId: tx.fromBranchId ? Number(tx.fromBranchId) : null,
        fromLabel:
          isFromCompany
            ? (canSeeCompany ? 'Company Main Account' : 'Head Office')
            : tx.fromEntityType === 'EXTERNAL_GATEWAY'
              ? (String(tx.paymentMethod || '').toUpperCase() === 'NEPALPAY_QR'
                  ? 'NEPALPAY QR'
                  : (tx.paymentMethod ? `${tx.paymentMethod} Gateway` : 'Payment Gateway'))
              : tx.fromEntityType === 'EXTERNAL'
                ? 'External / Capital Deposit'
                : tx.fromEntityType === 'CUSTOMER'
                  ? 'Customer'
                  : (fromBranch?.name || (tx.fromBranchId ? `Branch #${tx.fromBranchId}` : (tx.paymentMethod || 'External'))),
        toEntityType: tx.toEntityType,
        toBranchId: tx.toBranchId ? Number(tx.toBranchId) : null,
        toLabel:
          tx.toEntityType === 'COMPANY' || tx.toEntityType === 'ISP'
            ? 'Company Main Account'
            : tx.toEntityType === 'CUSTOMER'
              ? 'Customer Recharge'
              : (toBranch?.name || (tx.toBranchId ? `Branch #${tx.toBranchId}` : 'Company Main Account')),
        amount: roundMoney(tx.amount),
        paymentMethod: tx.paymentMethod,
        referenceNumber: tx.referenceNumber || null,
        notes: tx.notes || null,
        // Never leak Company Main Account before/after balances to non-company-admin users
        fromBalanceBefore:
          isFromCompany && !canSeeCompany
            ? null
            : (tx.fromBalanceBefore !== null && tx.fromBalanceBefore !== undefined ? roundMoney(tx.fromBalanceBefore) : null),
        fromBalanceAfter:
          isFromCompany && !canSeeCompany
            ? null
            : (tx.fromBalanceAfter !== null && tx.fromBalanceAfter !== undefined ? roundMoney(tx.fromBalanceAfter) : null),
        toBalanceBefore: tx.toBalanceBefore !== null && tx.toBalanceBefore !== undefined ? roundMoney(tx.toBalanceBefore) : null,
        toBalanceAfter: tx.toBalanceAfter !== null && tx.toBalanceAfter !== undefined ? roundMoney(tx.toBalanceAfter) : null,
        performedById: tx.performedById ? Number(tx.performedById) : null,
        performedByName: tx.performedByName || 'System',
        createdAt: tx.createdAt
      };
    });

    const filtered = enriched.filter((tx) => {
      if (!canSeeCompany && tx.transactionType === 'COMPANY_DEPOSIT') {
        return false;
      }
      if (allowedBranchIds) {
        const touchesAllowed =
          (tx.fromBranchId && allowedBranchIds.has(tx.fromBranchId)) ||
          (tx.toBranchId && allowedBranchIds.has(tx.toBranchId));
        if (!touchesAllowed) return false;
      }
      if (type !== 'ALL' && tx.transactionType !== type) return false;
      if (paymentMethod !== 'ALL' && String(tx.paymentMethod || '').toUpperCase() !== paymentMethod) return false;

      if (orgIdFilter && !isNaN(orgIdFilter)) {
        const orgAndChildren = new Set([orgIdFilter, ...(childIdsByOrg.get(orgIdFilter) || [])]);
        const matchOrg =
          (tx.fromBranchId && orgAndChildren.has(tx.fromBranchId)) ||
          (tx.toBranchId && orgAndChildren.has(tx.toBranchId));
        if (!matchOrg) return false;
      }

      if (branchIdFilter && !isNaN(branchIdFilter)) {
        if (tx.fromBranchId !== branchIdFilter && tx.toBranchId !== branchIdFilter) return false;
      }

      if (fromDate && !isNaN(fromDate.getTime())) {
        const start = new Date(fromDate);
        start.setHours(0, 0, 0, 0);
        if (new Date(tx.createdAt) < start) return false;
      }
      if (toDate && !isNaN(toDate.getTime())) {
        const end = new Date(toDate);
        end.setHours(23, 59, 59, 999);
        if (new Date(tx.createdAt) > end) return false;
      }

      if (search) {
        const hay = `${tx.id} ${tx.transactionType} ${tx.fromLabel} ${tx.toLabel} ${tx.paymentMethod} ${tx.referenceNumber || ''} ${tx.notes || ''} ${tx.performedByName || ''}`.toLowerCase();
        if (!hay.includes(search)) return false;
      }
      return true;
    });

    const total = filtered.length;
    const totalPages = Math.max(1, Math.ceil(total / limit));
    const safePage = Math.min(page, totalPages);
    const items = filtered.slice((safePage - 1) * limit, safePage * limit);
    const totalVolume = roundMoney(filtered.reduce((s, t) => s + t.amount, 0));

    return res.json({
      success: true,
      data: {
        transactions: items,
        totalVolume,
        pagination: {
          page: safePage,
          limit,
          total,
          totalPages
        }
      }
    });
  } catch (err) {
    return next(err);
  }
}

/**
 * GET /wallet/my-balance
 * Lightweight endpoint for the top navbar to always show remaining Organization & Branch wallet balance.
 * Accessible to all authenticated staff/admin/organization/branch users (returns null for customers).
 */
async function getMyWalletBalance(req, res, next) {
  const prisma = req.prisma;
  const ispId = Number(req.ispId);

  try {
    const roleLower = String(req.user?.role || '').trim().toLowerCase();
    const isSystemAdmin = ['administrator', 'admin', 'super admin', 'superadmin', 'isp_admin', 'isp admin'].includes(roleLower);
    const userPerms = Array.isArray(req.user?.permissions) ? req.user.permissions : [];
    if (roleLower === 'customer' || (!isSystemAdmin && !userPerms.includes('finance_show_balance_header'))) {
      return res.json({ success: true, data: null });
    }

    await ensureFinanceSchemaOnce(prisma);

    const [ispRows, branchRows] = await Promise.all([
      prisma.$queryRawUnsafe(
        'SELECT id, "companyName", "walletBalance" FROM "ISP" WHERE id = $1 LIMIT 1',
        ispId
      ),
      prisma.$queryRawUnsafe(
        'SELECT id, name, code, "parentId", "walletBalance", "isActive" FROM "branches" WHERE "ispId" = $1 AND "isDeleted" = FALSE ORDER BY name ASC',
        ispId
      )
    ]);

    const companyRow = ispRows?.[0] || { id: ispId, companyName: 'Company', walletBalance: 0 };
    const allBranches = (Array.isArray(branchRows) ? branchRows : []).map((b) => ({
      id: Number(b.id),
      name: b.name,
      code: b.code || null,
      parentId: b.parentId ? Number(b.parentId) : null,
      walletBalance: roundMoney(b.walletBalance),
      isActive: Boolean(b.isActive)
    }));
    const branchById = new Map(allBranches.map((b) => [b.id, b]));

    const isGlobal = !req.branchId;
    if (isGlobal) {
      const organizations = allBranches
        .filter((b) => !b.parentId)
        .map((org) => {
          const children = allBranches.filter((c) => c.parentId === org.id);
          const subBranchesBalance = roundMoney(children.reduce((s, c) => s + c.walletBalance, 0));
          return {
            id: org.id,
            name: org.name,
            code: org.code,
            walletBalance: org.walletBalance,
            subBranchCount: children.length,
            subBranchesBalance,
            subBranches: children.map((c) => ({
              id: c.id,
              name: c.name,
              code: c.code,
              walletBalance: c.walletBalance
            }))
          };
        });

      const subBranches = allBranches
        .filter((b) => Boolean(b.parentId))
        .map((sb) => ({
          id: sb.id,
          name: sb.name,
          code: sb.code,
          parentId: sb.parentId,
          parentName: branchById.get(sb.parentId)?.name || `Organization #${sb.parentId}`,
          walletBalance: sb.walletBalance
        }));

      const companyBalance = roundMoney(companyRow.walletBalance);
      const totalOrganizationBalance = roundMoney(organizations.reduce((s, o) => s + o.walletBalance, 0));
      const totalSubBranchBalance = roundMoney(subBranches.reduce((s, b) => s + b.walletBalance, 0));
      const canSeeCompany = isAdminOrFinanceGlobal(req);

      return res.json({
        success: true,
        data: {
          scope: 'GLOBAL',
          canManageCompanyWallet: canSeeCompany,
          company: canSeeCompany
            ? {
                id: Number(companyRow.id),
                name: companyRow.companyName || 'Company Main Account',
                walletBalance: companyBalance
              }
            : null,
          organization: null,
          branch: null,
          totalOrganizationBalance,
          totalSubBranchBalance,
          totalRemaining: canSeeCompany
            ? roundMoney(companyBalance + totalOrganizationBalance + totalSubBranchBalance)
            : roundMoney(totalOrganizationBalance + totalSubBranchBalance),
          organizations,
          subBranches
        }
      });
    }

    // Scoped Organization or Sub-Branch user
    const activeBranchId = Number(req.branchId || req.selectedBranchId || req.user?.branchId);
    const activeBranch = branchById.get(activeBranchId) || null;

    if (!activeBranch) {
      return res.json({
        success: true,
        data: {
          scope: 'BRANCH',
          canManageCompanyWallet: false,
          company: null,
          organization: null,
          branch: null,
          totalOrganizationBalance: 0,
          totalSubBranchBalance: 0,
          totalRemaining: 0,
          organizations: [],
          subBranches: []
        }
      });
    }

    if (activeBranch.parentId) {
      // Sub-Branch user or selected Sub-Branch: show ONLY this Sub-Branch's own remaining balance
      const parentOrg = branchById.get(activeBranch.parentId) || null;
      return res.json({
        success: true,
        data: {
          scope: 'BRANCH',
          canManageCompanyWallet: false,
          company: null,
          organization: null,
          branch: {
            id: activeBranch.id,
            name: activeBranch.name,
            code: activeBranch.code,
            parentId: activeBranch.parentId,
            walletBalance: activeBranch.walletBalance
          },
          totalOrganizationBalance: 0,
          totalSubBranchBalance: activeBranch.walletBalance,
          totalRemaining: activeBranch.walletBalance,
          organizations: [],
          subBranches: [
            {
              ...activeBranch,
              parentName: parentOrg?.name || `Organization #${activeBranch.parentId}`
            }
          ]
        }
      });
    }

    // Top-level Parent Organization user: show Organization balance + its Sub-Branches total balance
    const childBranches = allBranches
      .filter((b) => b.parentId === activeBranch.id)
      .map((sb) => ({
        id: sb.id,
        name: sb.name,
        code: sb.code,
        parentId: sb.parentId,
        parentName: activeBranch.name,
        walletBalance: sb.walletBalance
      }));
    const subBranchesTotal = roundMoney(childBranches.reduce((s, b) => s + b.walletBalance, 0));

    return res.json({
      success: true,
      data: {
        scope: 'ORGANIZATION',
        canManageCompanyWallet: false,
        company: null,
        organization: {
          id: activeBranch.id,
          name: activeBranch.name,
          code: activeBranch.code,
          walletBalance: activeBranch.walletBalance
        },
        branch: null,
        totalOrganizationBalance: activeBranch.walletBalance,
        totalSubBranchBalance: subBranchesTotal,
        totalRemaining: roundMoney(activeBranch.walletBalance + subBranchesTotal),
        organizations: [
          {
            ...activeBranch,
            subBranchCount: childBranches.length,
            subBranchesBalance: subBranchesTotal,
            subBranches: childBranches
          }
        ],
        subBranches: childBranches
      }
    });
  } catch (err) {
    return next(err);
  }
}

module.exports = {
  getMyWalletBalance,
  getWalletSummary,
  depositCompanyWallet,
  transferCompanyToOrganization,
  transferOrganizationToBranch,
  listWalletTransactions
};
