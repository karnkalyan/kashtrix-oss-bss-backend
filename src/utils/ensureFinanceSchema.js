/**
 * Idempotent MySQL schema bootstrapper for:
 * - branches.invoiceNumberRequired (default true)
 * - branches.walletBalance (default 0)
 * - ISP.walletBalance (default 0)
 * - wallet_transactions table
 *
 * Ensures zero-downtime startup even before `prisma db push` is executed.
 */

let ensurePromise = null;

async function ensureColumnExists(prisma, tableName, columnName, alterSql) {
  try {
    const rows = await prisma.$queryRawUnsafe(
      `SELECT COUNT(*) AS cnt FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ?`,
      tableName,
      columnName
    );
    const count = Number(rows?.[0]?.cnt || 0);
    if (count === 0) {
      await prisma.$executeRawUnsafe(alterSql);
      console.log(`[FinanceSchema] Added column ${tableName}.${columnName}`);
    }
  } catch (err) {
    console.warn(`[FinanceSchema] Column check warning (${tableName}.${columnName}):`, err.message);
  }
}

async function runEnsureFinanceSchema(prisma) {
  if (!prisma) return;

  await ensureColumnExists(
    prisma,
    'branches',
    'invoiceNumberRequired',
    'ALTER TABLE `branches` ADD COLUMN `invoiceNumberRequired` BOOLEAN NOT NULL DEFAULT TRUE'
  );

  await ensureColumnExists(
    prisma,
    'branches',
    'allowCredit',
    'ALTER TABLE `branches` ADD COLUMN `allowCredit` BOOLEAN NOT NULL DEFAULT TRUE'
  );

  await ensureColumnExists(
    prisma,
    'branches',
    'deductBalanceOnCredit',
    'ALTER TABLE `branches` ADD COLUMN `deductBalanceOnCredit` BOOLEAN NOT NULL DEFAULT TRUE'
  );

  await ensureColumnExists(
    prisma,
    'branches',
    'allowTrialToActive',
    'ALTER TABLE `branches` ADD COLUMN `allowTrialToActive` BOOLEAN NOT NULL DEFAULT TRUE'
  );

  await ensureColumnExists(
    prisma,
    'branches',
    'walletBalance',
    'ALTER TABLE `branches` ADD COLUMN `walletBalance` DOUBLE NOT NULL DEFAULT 0'
  );

  await ensureColumnExists(
    prisma,
    'branches',
    'isReseller',
    'ALTER TABLE `branches` ADD COLUMN `isReseller` BOOLEAN NOT NULL DEFAULT FALSE'
  );

  await ensureColumnExists(
    prisma,
    'branches',
    'accountingFinTag',
    'ALTER TABLE `branches` ADD COLUMN `accountingFinTag` VARCHAR(191) NULL'
  );

  await ensureColumnExists(
    prisma,
    'branches',
    'accountingFinTagCategory',
    'ALTER TABLE `branches` ADD COLUMN `accountingFinTagCategory` VARCHAR(120) NULL'
  );

  try {
    const reqCols = await prisma.$queryRawUnsafe(
      `SELECT IS_NULLABLE FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'branch_requests' AND COLUMN_NAME = 'customerId'`
    );
    if (String(reqCols?.[0]?.IS_NULLABLE || '').toUpperCase() === 'NO') {
      await prisma.$executeRawUnsafe('ALTER TABLE `branch_requests` MODIFY COLUMN `customerId` INT NULL');
      console.log('[FinanceSchema] Updated branch_requests.customerId to NULLABLE');
    }
  } catch (err) {
    console.warn('[FinanceSchema] branch_requests.customerId check warning:', err.message);
  }

  await ensureColumnExists(
    prisma,
    'ISP',
    'walletBalance',
    'ALTER TABLE `ISP` ADD COLUMN `walletBalance` DOUBLE NOT NULL DEFAULT 0'
  );

  await ensureColumnExists(
    prisma,
    'OneTimeCharge',
    'itemType',
    'ALTER TABLE `OneTimeCharge` ADD COLUMN `itemType` VARCHAR(50) NULL DEFAULT \'OTHER\''
  );
  await ensureColumnExists(
    prisma,
    'OneTimeCharge',
    'allowDiscount',
    'ALTER TABLE `OneTimeCharge` ADD COLUMN `allowDiscount` BOOLEAN NOT NULL DEFAULT FALSE'
  );
  await ensureColumnExists(
    prisma,
    'OneTimeCharge',
    'inventoryItemGroup',
    'ALTER TABLE `OneTimeCharge` ADD COLUMN `inventoryItemGroup` VARCHAR(120) NULL'
  );

  await ensureColumnExists(
    prisma,
    'CustomerDevice',
    'inventoryItemId',
    'ALTER TABLE `CustomerDevice` ADD COLUMN `inventoryItemId` INT NULL'
  );
  await ensureColumnExists(
    prisma,
    'CustomerDevice',
    'accountingItemName',
    'ALTER TABLE `CustomerDevice` ADD COLUMN `accountingItemName` VARCHAR(255) NULL'
  );
  await ensureColumnExists(
    prisma,
    'CustomerDevice',
    'quantity',
    'ALTER TABLE `CustomerDevice` ADD COLUMN `quantity` DOUBLE NULL DEFAULT 1'
  );

  await ensureColumnExists(
    prisma,
    'OrderDetail',
    'rate',
    'ALTER TABLE `OrderDetail` ADD COLUMN `rate` DOUBLE NULL'
  );
  await ensureColumnExists(
    prisma,
    'OrderDetail',
    'discountAmount',
    'ALTER TABLE `OrderDetail` ADD COLUMN `discountAmount` DOUBLE NULL DEFAULT 0'
  );
  await ensureColumnExists(
    prisma,
    'OrderDetail',
    'quantity',
    'ALTER TABLE `OrderDetail` ADD COLUMN `quantity` DOUBLE NULL DEFAULT 1'
  );

  await ensureColumnExists(
    prisma,
    'inventoryitem',
    'accountingItemId',
    'ALTER TABLE `inventoryitem` ADD COLUMN `accountingItemId` VARCHAR(80) NULL'
  );
  await ensureColumnExists(
    prisma,
    'inventoryitem',
    'accountingItemKey',
    'ALTER TABLE `inventoryitem` ADD COLUMN `accountingItemKey` VARCHAR(120) NULL'
  );
  await ensureColumnExists(
    prisma,
    'inventoryitem',
    'accountingProvider',
    'ALTER TABLE `inventoryitem` ADD COLUMN `accountingProvider` VARCHAR(40) NULL'
  );
  await ensureColumnExists(
    prisma,
    'inventoryitem',
    'itemGroup',
    'ALTER TABLE `inventoryitem` ADD COLUMN `itemGroup` VARCHAR(120) NULL'
  );
  await ensureColumnExists(
    prisma,
    'inventoryitem',
    'itemCode',
    'ALTER TABLE `inventoryitem` ADD COLUMN `itemCode` VARCHAR(80) NULL'
  );
  await ensureColumnExists(
    prisma,
    'inventoryitem',
    'unit',
    'ALTER TABLE `inventoryitem` ADD COLUMN `unit` VARCHAR(60) NULL'
  );
  await ensureColumnExists(
    prisma,
    'inventoryitem',
    'unitSymbol',
    'ALTER TABLE `inventoryitem` ADD COLUMN `unitSymbol` VARCHAR(30) NULL'
  );
  await ensureColumnExists(
    prisma,
    'inventoryitem',
    'isTaxable',
    'ALTER TABLE `inventoryitem` ADD COLUMN `isTaxable` BOOLEAN NOT NULL DEFAULT TRUE'
  );
  await ensureColumnExists(
    prisma,
    'inventoryitem',
    'isTscApplied',
    'ALTER TABLE `inventoryitem` ADD COLUMN `isTscApplied` BOOLEAN NOT NULL DEFAULT FALSE'
  );
  await ensureColumnExists(
    prisma,
    'inventoryitem',
    'salesRate',
    'ALTER TABLE `inventoryitem` ADD COLUMN `salesRate` DOUBLE NULL'
  );
  await ensureColumnExists(
    prisma,
    'inventoryitem',
    'purchaseRate',
    'ALTER TABLE `inventoryitem` ADD COLUMN `purchaseRate` DOUBLE NULL'
  );
  await ensureColumnExists(
    prisma,
    'inventoryitem',
    'isUsedInAccounting',
    'ALTER TABLE `inventoryitem` ADD COLUMN `isUsedInAccounting` BOOLEAN NOT NULL DEFAULT FALSE'
  );
  await ensureColumnExists(
    prisma,
    'inventoryitem',
    'accountingUsedNote',
    'ALTER TABLE `inventoryitem` ADD COLUMN `accountingUsedNote` VARCHAR(255) NULL'
  );
  await ensureColumnExists(
    prisma,
    'wallet_transactions',
    'orderId',
    'ALTER TABLE `wallet_transactions` ADD COLUMN `orderId` INT NULL'
  );
  await ensureColumnExists(
    prisma,
    'CustomerDocument',
    'documentTag',
    'ALTER TABLE `CustomerDocument` ADD COLUMN `documentTag` VARCHAR(120) NULL'
  );
  await ensureColumnExists(
    prisma,
    'CustomerDocument',
    'verificationStatus',
    "ALTER TABLE `CustomerDocument` ADD COLUMN `verificationStatus` VARCHAR(32) NOT NULL DEFAULT 'PENDING'"
  );
  await ensureColumnExists(
    prisma,
    'CustomerDocument',
    'verifiedById',
    'ALTER TABLE `CustomerDocument` ADD COLUMN `verifiedById` INT NULL'
  );
  await ensureColumnExists(
    prisma,
    'CustomerDocument',
    'verifiedAt',
    'ALTER TABLE `CustomerDocument` ADD COLUMN `verifiedAt` DATETIME(3) NULL'
  );
  await ensureColumnExists(
    prisma,
    'CustomerDocument',
    'rejectionReason',
    'ALTER TABLE `CustomerDocument` ADD COLUMN `rejectionReason` VARCHAR(500) NULL'
  );
  await ensureColumnExists(
    prisma,
    'CustomerOrderManagement',
    'accountingApiEndpoint',
    'ALTER TABLE `CustomerOrderManagement` ADD COLUMN `accountingApiEndpoint` VARCHAR(255) NULL'
  );
  await ensureColumnExists(
    prisma,
    'CustomerOrderManagement',
    'accountingApiPayload',
    'ALTER TABLE `CustomerOrderManagement` ADD COLUMN `accountingApiPayload` JSON NULL'
  );
  await ensureColumnExists(
    prisma,
    'CustomerOrderManagement',
    'accountingApiResponse',
    'ALTER TABLE `CustomerOrderManagement` ADD COLUMN `accountingApiResponse` JSON NULL'
  );

  try {
    await prisma.$executeRawUnsafe(`
      CREATE TABLE IF NOT EXISTS \`accounting_api_logs\` (
        \`id\` INT NOT NULL AUTO_INCREMENT,
        \`ispId\` INT NOT NULL,
        \`orderId\` INT NULL,
        \`invoiceId\` VARCHAR(191) NULL,
        \`provider\` VARCHAR(64) NOT NULL,
        \`method\` VARCHAR(16) NOT NULL DEFAULT 'POST',
        \`endpoint\` VARCHAR(255) NOT NULL,
        \`requestPayload\` JSON NULL,
        \`responsePayload\` JSON NULL,
        \`statusCode\` INT NULL,
        \`success\` BOOLEAN NOT NULL DEFAULT FALSE,
        \`errorMessage\` TEXT NULL,
        \`createdAt\` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
        PRIMARY KEY (\`id\`),
        INDEX \`accounting_api_logs_ispId_idx\` (\`ispId\`),
        INDEX \`accounting_api_logs_orderId_idx\` (\`orderId\`),
        INDEX \`accounting_api_logs_provider_idx\` (\`provider\`)
      ) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci
    `);
  } catch (err) {
    console.warn('[ensureFinanceSchema] accounting_api_logs table warning:', err.message);
  }

  try {
    await prisma.$executeRawUnsafe(`
      CREATE TABLE IF NOT EXISTS \`wallet_transactions\` (
        \`id\` INT NOT NULL AUTO_INCREMENT,
        \`ispId\` INT NOT NULL,
        \`transactionType\` VARCHAR(50) NOT NULL,
        \`fromEntityType\` VARCHAR(30) NOT NULL,
        \`fromBranchId\` INT NULL,
        \`toEntityType\` VARCHAR(30) NOT NULL,
        \`toBranchId\` INT NULL,
        \`amount\` DOUBLE NOT NULL,
        \`paymentMethod\` VARCHAR(60) NOT NULL DEFAULT 'CASH',
        \`referenceNumber\` VARCHAR(120) NULL,
        \`notes\` TEXT NULL,
        \`fromBalanceBefore\` DOUBLE NULL,
        \`fromBalanceAfter\` DOUBLE NULL,
        \`toBalanceBefore\` DOUBLE NULL,
        \`toBalanceAfter\` DOUBLE NULL,
        \`performedById\` INT NULL,
        \`performedByName\` VARCHAR(150) NULL,
        \`createdAt\` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
        PRIMARY KEY (\`id\`),
        INDEX \`wallet_transactions_ispId_createdAt_idx\` (\`ispId\`, \`createdAt\`),
        INDEX \`wallet_transactions_ispId_transactionType_idx\` (\`ispId\`, \`transactionType\`),
        INDEX \`wallet_transactions_fromBranchId_idx\` (\`fromBranchId\`),
        INDEX \`wallet_transactions_toBranchId_idx\` (\`toBranchId\`)
      ) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci
    `);
  } catch (err) {
    console.warn('[FinanceSchema] Table check warning (wallet_transactions):', err.message);
  }

  try {
    await prisma.$executeRawUnsafe(`
      CREATE TABLE IF NOT EXISTS \`payment_gateway_credentials\` (
        \`id\` INT NOT NULL AUTO_INCREMENT,
        \`ispId\` INT NOT NULL,
        \`gatewaySlug\` VARCHAR(80) NOT NULL DEFAULT 'external',
        \`gatewayName\` VARCHAR(120) NOT NULL,
        \`paymentMode\` VARCHAR(60) NOT NULL DEFAULT 'EXTERNAL',
        \`username\` VARCHAR(120) NOT NULL,
        \`passwordHash\` VARCHAR(255) NOT NULL,
        \`clientSecretHash\` VARCHAR(255) NULL,
        \`description\` TEXT NULL,
        \`allowedIps\` TEXT NULL,
        \`isActive\` BOOLEAN NOT NULL DEFAULT TRUE,
        \`isBanned\` BOOLEAN NOT NULL DEFAULT FALSE,
        \`banReason\` VARCHAR(255) NULL,
        \`bannedAt\` DATETIME(3) NULL,
        \`lastUsedAt\` DATETIME(3) NULL,
        \`createdById\` INT NULL,
        \`createdAt\` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
        \`updatedAt\` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
        PRIMARY KEY (\`id\`),
        UNIQUE INDEX \`payment_gateway_credentials_username_key\` (\`username\`),
        INDEX \`payment_gateway_credentials_ispId_idx\` (\`ispId\`),
        INDEX \`payment_gateway_credentials_isp_status_idx\` (\`ispId\`, \`isActive\`, \`isBanned\`)
      ) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci
    `);
  } catch (err) {
    console.warn('[FinanceSchema] Table check warning (payment_gateway_credentials):', err.message);
  }

  try {
    await prisma.$executeRawUnsafe(`
      CREATE TABLE IF NOT EXISTS \`payment_gateway_tokens\` (
        \`id\` INT NOT NULL AUTO_INCREMENT,
        \`credentialId\` INT NOT NULL,
        \`ispId\` INT NOT NULL,
        \`token\` VARCHAR(512) NOT NULL,
        \`type\` VARCHAR(20) NOT NULL DEFAULT 'access',
        \`expiresAt\` DATETIME(3) NOT NULL,
        \`isRevoked\` BOOLEAN NOT NULL DEFAULT FALSE,
        \`createdAt\` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
        PRIMARY KEY (\`id\`),
        UNIQUE INDEX \`payment_gateway_tokens_token_key\` (\`token\`),
        INDEX \`payment_gateway_tokens_cred_revoked_idx\` (\`credentialId\`, \`isRevoked\`),
        INDEX \`payment_gateway_tokens_ispId_idx\` (\`ispId\`)
      ) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci
    `);
  } catch (err) {
    console.warn('[FinanceSchema] Table check warning (payment_gateway_tokens):', err.message);
  }

  try {
    await prisma.$executeRawUnsafe(`
      CREATE TABLE IF NOT EXISTS \`payment_gateway_sessions\` (
        \`id\` INT NOT NULL AUTO_INCREMENT,
        \`requestId\` VARCHAR(120) NOT NULL,
        \`ispId\` INT NOT NULL,
        \`credentialId\` INT NOT NULL,
        \`gatewaySlug\` VARCHAR(80) NOT NULL DEFAULT 'external',
        \`gatewayName\` VARCHAR(120) NOT NULL,
        \`customerId\` INT NOT NULL,
        \`customerUsername\` VARCHAR(120) NULL,
        \`packageId\` INT NULL,
        \`packageName\` VARCHAR(200) NULL,
        \`duration\` VARCHAR(60) NULL,
        \`amount\` DOUBLE NOT NULL,
        \`paymentMode\` VARCHAR(60) NOT NULL DEFAULT 'EXTERNAL',
        \`status\` VARCHAR(30) NOT NULL DEFAULT 'INITIATED',
        \`referenceCode\` VARCHAR(120) NULL,
        \`orderId\` INT NULL,
        \`subscriptionId\` INT NULL,
        \`meta\` LONGTEXT NULL,
        \`expiresAt\` DATETIME(3) NOT NULL,
        \`completedAt\` DATETIME(3) NULL,
        \`createdAt\` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
        \`updatedAt\` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
        PRIMARY KEY (\`id\`),
        UNIQUE INDEX \`payment_gateway_sessions_requestId_key\` (\`requestId\`),
        INDEX \`payment_gateway_sessions_isp_created_idx\` (\`ispId\`, \`createdAt\`),
        INDEX \`payment_gateway_sessions_cred_idx\` (\`credentialId\`),
        INDEX \`payment_gateway_sessions_ref_idx\` (\`referenceCode\`)
      ) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci
    `);
  } catch (err) {
    console.warn('[FinanceSchema] Table check warning (payment_gateway_sessions):', err.message);
  }

  await ensureColumnExists(
    prisma,
    'payment_gateway_credentials',
    'gatewaySlug',
    "ALTER TABLE `payment_gateway_credentials` ADD COLUMN `gatewaySlug` VARCHAR(80) NOT NULL DEFAULT 'external' AFTER `ispId`"
  );

  await ensureColumnExists(
    prisma,
    'payment_gateway_sessions',
    'gatewaySlug',
    "ALTER TABLE `payment_gateway_sessions` ADD COLUMN `gatewaySlug` VARCHAR(80) NOT NULL DEFAULT 'external' AFTER `credentialId`"
  );

  // Widen ONTDetails.fsp from VARCHAR(20) to VARCHAR(100) so SNMP/OLT service ports never overflow
  try {
    const fspCol = await prisma.$queryRawUnsafe(
      `SELECT TABLE_NAME, CHARACTER_MAXIMUM_LENGTH
       FROM information_schema.COLUMNS
       WHERE TABLE_SCHEMA = DATABASE()
         AND LOWER(TABLE_NAME) = 'ontdetails'
         AND COLUMN_NAME = 'fsp'
       LIMIT 1`
    );
    const maxLen = Number(fspCol?.[0]?.CHARACTER_MAXIMUM_LENGTH || 0);
    const tableName = fspCol?.[0]?.TABLE_NAME;
    if (tableName && maxLen > 0 && maxLen < 100) {
      await prisma.$executeRawUnsafe(`ALTER TABLE \`${tableName}\` MODIFY COLUMN \`fsp\` VARCHAR(100) NOT NULL`);
      console.log(`[FinanceSchema] Widened ${tableName}.fsp from VARCHAR(${maxLen}) to VARCHAR(100)`);
    }
  } catch (err) {
    console.warn('[FinanceSchema] ONTDetails.fsp widen warning:', err.message);
  }
}

function ensureFinanceSchemaOnce(prisma) {
  if (!ensurePromise) {
    ensurePromise = runEnsureFinanceSchema(prisma).catch((err) => {
      ensurePromise = null;
      console.warn('[FinanceSchema] Bootstrap failed:', err.message);
    });
  }
  return ensurePromise;
}

module.exports = {
  ensureFinanceSchemaOnce,
  runEnsureFinanceSchema
};
