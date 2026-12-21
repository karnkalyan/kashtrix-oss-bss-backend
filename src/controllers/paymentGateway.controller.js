const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const bcrypt = require('bcrypt');
const { ensureFinanceSchemaOnce } = require('../utils/ensureFinanceSchema');
const { logAudit } = require('../utils/auditLogger');
const {
  PAYMENT_GATEWAY_JWT_SECRET,
  RESERVED_GATEWAY_SLUGS,
  normalizeGatewaySlug,
  checkGatewaySlugMatch,
  getClientIp,
  isIpAllowed
} = require('../middlewares/paymentGatewayAuth');
const {
  processPayment,
  checkStatus,
  getCustomerContext
} = require('./externalPayment.controller');
const { fetchPlanPackagesForCustomer } = require('../utils/gatewayPackagesHelper');
const { getRequestBaseUrl } = require('../utils/requestBaseUrl');

function decodeMaybeBase64(val) {
  if (!val || typeof val !== 'string') return '';
  const trimmed = val.trim();
  try {
    const decoded = Buffer.from(trimmed, 'base64').toString('utf8');
    if (decoded && Buffer.from(decoded, 'utf8').toString('base64') === trimmed) {
      return decoded;
    }
  } catch (_) {}
  return trimmed;
}

function generateRequestId(prefix = 'PG') {
  const datePart = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  const rand = crypto.randomBytes(5).toString('hex').toUpperCase();
  return `${prefix}-${datePart}-${rand}`;
}

async function issueGatewayTokens(prisma, credential) {
  const accessTokenExpiry = 86400; // 24 hours
  const refreshTokenExpiry = 604800; // 7 days
  const gatewaySlug = normalizeGatewaySlug(credential.gatewaySlug || credential.gatewayName || 'external');

  const payloadBase = {
    credentialId: Number(credential.id),
    ispId: Number(credential.ispId),
    username: credential.username,
    gatewaySlug,
    gatewayName: credential.gatewayName,
    paymentMode: credential.paymentMode || 'EXTERNAL',
    service: 'PAYMENT_GATEWAY',
    iat: Math.floor(Date.now() / 1000)
  };

  const accessToken = jwt.sign({ ...payloadBase, type: 'access' }, PAYMENT_GATEWAY_JWT_SECRET, {
    expiresIn: accessTokenExpiry
  });
  const refreshToken = jwt.sign({ ...payloadBase, type: 'refresh' }, PAYMENT_GATEWAY_JWT_SECRET, {
    expiresIn: refreshTokenExpiry
  });

  const accessExp = new Date(Date.now() + accessTokenExpiry * 1000);
  const refreshExp = new Date(Date.now() + refreshTokenExpiry * 1000);

  await prisma.$executeRawUnsafe(
    `INSERT INTO "payment_gateway_tokens" ("credentialId", "ispId", token, type, "expiresAt", "isRevoked", "createdAt") VALUES ($1, $2, $3, 'access', $4, FALSE, NOW())`,
    Number(credential.id),
    Number(credential.ispId),
    accessToken,
    accessExp
  );
  await prisma.$executeRawUnsafe(
    `INSERT INTO "payment_gateway_tokens" ("credentialId", "ispId", token, type, "expiresAt", "isRevoked", "createdAt") VALUES ($1, $2, $3, 'refresh', $4, FALSE, NOW())`,
    Number(credential.id),
    Number(credential.ispId),
    refreshToken,
    refreshExp
  );

  await prisma
    .$executeRawUnsafe(
      'UPDATE "payment_gateway_credentials" SET "lastUsedAt" = NOW() WHERE id = $1',
      Number(credential.id)
    )
    .catch(() => {});

  return {
    accessToken,
    refreshToken,
    expiresIn: accessTokenExpiry,
    refreshExpiresIn: refreshTokenExpiry,
    gatewaySlug
  };
}

// =============================================================================
// 1. PUBLIC GATEWAY API: ACCESS TOKEN
//    POST /api/paymentgateway/:gateway/access-token (and /access-token)
// =============================================================================
async function getAccessToken(req, res) {
  const prisma = req.prisma;
  try {
    await ensureFinanceSchemaOnce(prisma);

    const body = req.body || {};
    const grantType = String(body.grant_type || 'password').trim().toLowerCase();
    const clientIp = getClientIp(req);

    // Refresh Token Grant
    if (grantType === 'refresh_token') {
      const refreshToken = String(body.refresh_token || '').trim();
      if (!refreshToken) {
        return res.status(400).json({
          response_code: 1,
          error_code: 'PG_2001',
          response_message: 'BAD_REQUEST',
          error: 'refresh_token is required'
        });
      }

      let decoded;
      try {
        decoded = jwt.verify(refreshToken, PAYMENT_GATEWAY_JWT_SECRET);
      } catch (err) {
        return res.status(401).json({
          response_code: 1,
          error_code: 'PG_1005',
          response_message: 'INVALID_TOKEN',
          error: 'Invalid or expired refresh_token'
        });
      }
      if (decoded.service !== 'PAYMENT_GATEWAY' || decoded.type !== 'refresh') {
        return res.status(401).json({
          response_code: 1,
          error_code: 'PG_1005',
          response_message: 'INVALID_TOKEN',
          error: 'Invalid refresh token type'
        });
      }

      const tokenRows = await prisma.$queryRawUnsafe(
        `SELECT id, "credentialId", "expiresAt", "isRevoked" FROM "payment_gateway_tokens" WHERE token = $1 AND type = 'refresh' LIMIT 1`,
        refreshToken
      );
      const tokenRow = tokenRows?.[0];
      if (!tokenRow || Boolean(tokenRow.isRevoked)) {
        return res.status(401).json({
          response_code: 1,
          error_code: 'PG_1006',
          response_message: 'TOKEN_REVOKED',
          error: 'Refresh token has been revoked'
        });
      }
      if (new Date(tokenRow.expiresAt) < new Date()) {
        return res.status(401).json({
          response_code: 1,
          error_code: 'PG_1005',
          response_message: 'TOKEN_EXPIRED',
          error: 'Refresh token has expired'
        });
      }

      const credRows = await prisma.$queryRawUnsafe(
        'SELECT * FROM "payment_gateway_credentials" WHERE id = $1 LIMIT 1',
        Number(tokenRow.credentialId)
      );
      const credential = credRows?.[0];
      if (!credential) {
        return res.status(401).json({
          response_code: 1,
          error_code: 'PG_1001',
          response_message: 'CREDENTIAL_NOT_FOUND',
          error: 'Credential not found'
        });
      }

      const slugCheck = checkGatewaySlugMatch(req, credential);
      if (!slugCheck.ok) {
        return res.status(403).json({
          response_code: 1,
          error_code: 'PG_1008',
          response_message: 'GATEWAY_MISMATCH',
          error: `Credential "${credential.username}" is assigned to gateway "${slugCheck.credentialSlug}", not "${slugCheck.requestedSlug}".`
        });
      }

      if (Boolean(credential.isBanned)) {
        return res.status(403).json({
          response_code: 1,
          error_code: 'PG_1002',
          response_message: 'CREDENTIAL_BANNED',
          error: credential.banReason ? `Credential is banned: ${credential.banReason}` : 'Credential is banned'
        });
      }
      if (!Boolean(credential.isActive)) {
        return res.status(401).json({
          response_code: 1,
          error_code: 'PG_1003',
          response_message: 'CREDENTIAL_DISABLED',
          error: 'Credential is disabled'
        });
      }
      if (!isIpAllowed(credential.allowedIps, clientIp)) {
        return res.status(403).json({
          response_code: 1,
          error_code: 'PG_1007',
          response_message: 'IP_NOT_ALLOWED',
          error: `IP ${clientIp} is not allowed`
        });
      }

      await prisma.$executeRawUnsafe(
        'UPDATE "payment_gateway_tokens" SET "isRevoked" = TRUE WHERE id = $1',
        Number(tokenRow.id)
      );

      const tokens = await issueGatewayTokens(prisma, credential);
      return res.json({
        response_code: 0,
        error_code: 'PG_0000',
        response_message: 'SUCCESS',
        access_token: tokens.accessToken,
        token_type: 'Bearer',
        expires_in: tokens.expiresIn,
        refresh_token: tokens.refreshToken,
        refresh_token_expires_in: tokens.refreshExpiresIn,
        gateway: tokens.gatewaySlug,
        gateway_name: credential.gatewayName,
        payment_mode: credential.paymentMode
      });
    }

    // Password Grant (also accepts Basic Auth header)
    let rawUsername = body.username || body.client_id || '';
    let rawPassword = body.password || '';
    const rawSecret = body.client_secret || '';

    if ((!rawUsername || !rawPassword) && req.headers.authorization?.startsWith('Basic ')) {
      try {
        const decodedBasic = Buffer.from(req.headers.authorization.substring(6).trim(), 'base64').toString('utf8');
        const idx = decodedBasic.indexOf(':');
        if (idx > 0) {
          rawUsername = rawUsername || decodedBasic.slice(0, idx);
          rawPassword = rawPassword || decodedBasic.slice(idx + 1);
        }
      } catch (_) {}
    }

    const cleanUsername = String(rawUsername || '').trim();
    const rawPasswordStr = String(rawPassword || '').trim();
    if (!cleanUsername || !rawPasswordStr) {
      return res.status(400).json({
        response_code: 1,
        error_code: 'PG_2001',
        response_message: 'BAD_REQUEST',
        error: 'username and password are required'
      });
    }

    const credRows = await prisma.$queryRawUnsafe(
      'SELECT * FROM "payment_gateway_credentials" WHERE username = $1 LIMIT 1',
      cleanUsername
    );
    const credential = credRows?.[0];
    if (!credential) {
      return res.status(401).json({
        response_code: 1,
        error_code: 'PG_1001',
        response_message: 'INVALID_CREDENTIALS',
        error: 'Invalid username or password'
      });
    }

    const slugCheck = checkGatewaySlugMatch(req, credential);
    if (!slugCheck.ok) {
      return res.status(403).json({
        response_code: 1,
        error_code: 'PG_1008',
        response_message: 'GATEWAY_MISMATCH',
        error: `Credential "${credential.username}" is assigned to gateway "${slugCheck.credentialSlug}", not "${slugCheck.requestedSlug}".`
      });
    }

    if (Boolean(credential.isBanned)) {
      return res.status(403).json({
        response_code: 1,
        error_code: 'PG_1002',
        response_message: 'CREDENTIAL_BANNED',
        error: credential.banReason ? `Credential is banned: ${credential.banReason}` : 'Credential is banned'
      });
    }

    if (!Boolean(credential.isActive)) {
      return res.status(401).json({
        response_code: 1,
        error_code: 'PG_1003',
        response_message: 'CREDENTIAL_DISABLED',
        error: 'Credential is disabled'
      });
    }

    if (!isIpAllowed(credential.allowedIps, clientIp)) {
      return res.status(403).json({
        response_code: 1,
        error_code: 'PG_1007',
        response_message: 'IP_NOT_ALLOWED',
        error: `IP (${clientIp}) is not allowed for this gateway credential`
      });
    }

    // Support plain password and eSewa-style Base64-encoded password
    const maybeDecodedPassword = decodeMaybeBase64(rawPasswordStr);
    let isPasswordValid = await bcrypt.compare(rawPasswordStr, credential.passwordHash);
    if (!isPasswordValid && maybeDecodedPassword !== rawPasswordStr) {
      isPasswordValid = await bcrypt.compare(maybeDecodedPassword, credential.passwordHash);
    }
    if (!isPasswordValid) {
      return res.status(401).json({
        response_code: 1,
        error_code: 'PG_1001',
        response_message: 'INVALID_CREDENTIALS',
        error: 'Invalid username or password'
      });
    }

    if (credential.clientSecretHash) {
      if (!rawSecret) {
        return res.status(401).json({
          response_code: 1,
          error_code: 'PG_1001',
          response_message: 'INVALID_CREDENTIALS',
          error: 'client_secret is required for this credential'
        });
      }
      const rawSecretStr = String(rawSecret).trim();
      const maybeDecodedSecret = decodeMaybeBase64(rawSecretStr);
      let isSecretValid = await bcrypt.compare(rawSecretStr, credential.clientSecretHash);
      if (!isSecretValid && maybeDecodedSecret !== rawSecretStr) {
        isSecretValid = await bcrypt.compare(maybeDecodedSecret, credential.clientSecretHash);
      }
      if (!isSecretValid) {
        return res.status(401).json({
          response_code: 1,
          error_code: 'PG_1001',
          response_message: 'INVALID_CREDENTIALS',
          error: 'Invalid client_secret'
        });
      }
    }

    const tokens = await issueGatewayTokens(prisma, credential);

    return res.json({
      response_code: 0,
      error_code: 'PG_0000',
      response_message: 'SUCCESS',
      access_token: tokens.accessToken,
      token_type: 'Bearer',
      expires_in: tokens.expiresIn,
      refresh_token: tokens.refreshToken,
      refresh_token_expires_in: tokens.refreshExpiresIn,
      gateway: tokens.gatewaySlug,
      gateway_name: credential.gatewayName,
      payment_mode: credential.paymentMode
    });
  } catch (err) {
    console.error('[paymentGateway.getAccessToken] Error:', err);
    return res.status(500).json({
      response_code: 1,
      error_code: 'PG_5000',
      response_message: 'INTERNAL_SERVER_ERROR',
      error: err.message || 'Failed to generate access token'
    });
  }
}

// =============================================================================
// 2. PUBLIC GATEWAY API: INQUIRY (Clean eSewa-like response)
//    - Auto-scoped to credential's ISP ID
//    - No payment_modes or internal gateway metadata exposed (handled automatically by credential)
//    - Each package returns only package_id, name, duration, and single applicable amount
//      (renewal price if customer is rechargeable, otherwise new connection price)
// =============================================================================
async function inquiry(req, res) {
  const prisma = req.prisma;
  try {
    const body = req.body || {};
    const query = req.query || {};

    let lookupType = query.lookup_type || query.type || body.lookup_type || body.lookupType || body.searchBy || 'all';
    let lookupValue = null;

    if (body.secondary_number || body.secondaryNumber || body.secondary_phone || body.secondaryPhone) {
      lookupValue = body.secondary_number || body.secondaryNumber || body.secondary_phone || body.secondaryPhone;
      if (lookupType === 'all') lookupType = 'secondary_number';
    } else if (body.phone || body.phoneNumber || body.phone_number || body.mobile) {
      lookupValue = body.phone || body.phoneNumber || body.phone_number || body.mobile;
      if (lookupType === 'all') lookupType = 'phone';
    } else if (body.email || body.customer_email || body.customerEmail) {
      lookupValue = body.email || body.customer_email || body.customerEmail;
      if (lookupType === 'all') lookupType = 'email';
    } else if (body.subscriber_user || body.subscriberUser || body.subscriber_username) {
      lookupValue = body.subscriber_user || body.subscriberUser || body.subscriber_username;
      if (lookupType === 'all') lookupType = 'subscriber_user';
    } else {
      lookupValue =
        req.params?.request_id ||
        body.username ||
        body.customer_username ||
        body.customerUsername ||
        body.customer_id ||
        body.customerId ||
        body.request_id ||
        query.username ||
        query.customer_id ||
        query.request_id ||
        query.phone ||
        query.email;
    }

    if (!lookupValue) {
      return res.status(400).json({
        response_code: 1,
        error_code: 'PG_2001',
        response_message: 'BAD_REQUEST',
        error: 'Customer identifier (username, customer_id, phone, or email) is required'
      });
    }

    const ctx = await getCustomerContext(req, lookupValue, null, null, null, lookupType);
    const {
      customer,
      pkg,
      totalAmount,
      fullName,
      primaryConnectionUsername,
      payOnlyInvoices,
      unpaidInvoices,
      unpaidPackages
    } = ctx;

    const currentExpiry = customer.customerSubscriptions?.[0]?.planEnd
      ? new Date(customer.customerSubscriptions[0].planEnd).toISOString().slice(0, 10)
      : null;

    // If customer has ANY unpaid invoice (Credit recharge / Custom invoice), show ONLY unpaid invoice(s) to pay first!
    if (payOnlyInvoices && unpaidInvoices.length > 0) {
      return res.status(200).json({
        response_code: 0,
        error_code: 'PG_0000',
        response_message: 'success',
        request_id: String(lookupValue),
        payment_type: 'UNPAID_INVOICE',
        amount: Number(totalAmount || 0),
        customer: {
          id: customer.id,
          customer_unique_id: customer.customerUniqueId || String(customer.id),
          customer_name: fullName,
          username: primaryConnectionUsername,
          phone: customer.lead?.phoneNumber || null,
          status: customer.status,
          expiry_date: currentExpiry
        },
        unpaid_invoices: unpaidInvoices,
        packages: unpaidPackages
      });
    }

    // Normal case (no unpaid invoices): show all isOnline: true packages of the customer's assigned/upgraded speed plan
    const planPackages = await fetchPlanPackagesForCustomer(
      prisma,
      customer,
      customer.subscribedPkg || customer.packagePrice || pkg
    );

    const packages = planPackages.map((p) => ({
      package_id: p.id,
      name: p.packageName,
      duration: p.packageDuration,
      amount: Number(p.amount || 0)
    }));

    return res.status(200).json({
      response_code: 0,
      error_code: 'PG_0000',
      response_message: 'success',
      request_id: String(lookupValue),
      payment_type: 'PACKAGE_RENEWAL',
      amount: Number(totalAmount || 0),
      customer: {
        id: customer.id,
        customer_unique_id: customer.customerUniqueId || String(customer.id),
        customer_name: fullName,
        username: primaryConnectionUsername,
        phone: customer.lead?.phoneNumber || null,
        status: customer.status,
        expiry_date: currentExpiry
      },
      current_package: {
        package_id: pkg.id,
        name: pkg.packageName,
        duration: pkg.packageDuration,
        amount: Number(totalAmount || 0)
      },
      packages
    });
  } catch (err) {
    console.error('[paymentGateway.inquiry] Error:', err);
    const statusCode = err.statusCode || 400;
    const errorCode = err.code === '02' ? 'PG_2002' : err.code === '03' ? 'PG_2003' : statusCode >= 500 ? 'PG_5000' : 'PG_2001';
    return res.status(statusCode).json({
      response_code: 1,
      error_code: errorCode,
      response_message: errorCode === 'PG_2002' ? 'CUSTOMER_NOT_FOUND' : errorCode === 'PG_2003' ? 'NO_SUBSCRIBED_PACKAGE' : 'FAILED',
      error: err.message || 'Inquiry failed'
    });
  }
}

// =============================================================================
// 3. PUBLIC GATEWAY API: INITIATE
// =============================================================================
async function initiatePayment(req, res) {
  const prisma = req.prisma;
  try {
    await ensureFinanceSchemaOnce(prisma);
    const body = req.body || {};

    const lookupValue =
      body.username ||
      body.customer_username ||
      body.customerUsername ||
      body.customer_id ||
      body.customerId ||
      body.request_id ||
      body.phone ||
      body.mobile ||
      body.email ||
      body.subscriber_user;

    if (!lookupValue) {
      return res.status(400).json({
        response_code: 1,
        error_code: 'PG_2001',
        response_message: 'BAD_REQUEST',
        error: 'Customer identifier (username, customer_id, phone, or email) is required'
      });
    }

    const lookupType = body.lookup_type || body.lookupType || 'all';
    const packageId = body.package_id || body.packageId || null;
    const requestedInvoiceId = body.invoice_id || body.invoiceId || null;
    const duration = body.duration || null;
    const requestedAmount = body.amount !== undefined && body.amount !== null && body.amount !== '' ? Number(body.amount) : null;
    const paymentMode = String(body.payment_mode || req.gatewayCredential?.paymentMode || 'EXTERNAL')
      .trim()
      .toUpperCase();
    const gatewaySlug = req.gatewayCredential?.gatewaySlug || 'external';

    const ctx = await getCustomerContext(req, lookupValue, packageId, duration, body.package_name || null, lookupType, requestedInvoiceId);
    const expectedAmount = Math.round(Number(ctx.totalAmount || 0) * 100) / 100;

    if (requestedAmount !== null && !isNaN(requestedAmount)) {
      if (Math.abs(requestedAmount - expectedAmount) > 0.5) {
        return res.status(400).json({
          response_code: 1,
          error_code: 'PG_3001',
          response_message: 'AMOUNT_MISMATCH',
          error: `Expected amount is NPR ${expectedAmount}, but received NPR ${requestedAmount}`,
          expected_amount: expectedAmount,
          received_amount: requestedAmount
        });
      }
    }

    const requestId = generateRequestId('PG');
    const expiresAt = new Date(Date.now() + 30 * 60 * 1000);
    const isUnpaidFlow = Boolean(ctx.payOnlyInvoices && ctx.unpaidOrderIds?.length > 0);
    const packageName = isUnpaidFlow
      ? (ctx.unpaidPackages?.[0]?.name || `Unpaid Invoice(s)`)
      : (ctx.pkg?.packagePlanDetails?.planName || ctx.pkg?.packageName || 'Internet Package');
    const packageDuration = isUnpaidFlow ? 'Unpaid Invoice' : (ctx.pkg?.packageDuration || duration || '1 Month');
    const metaPayload = JSON.stringify({
      externalReference: body.external_reference || body.reference_code || null,
      lookupValue: String(lookupValue),
      lookupType,
      customerUniqueId: ctx.customer.customerUniqueId || null,
      fullName: ctx.fullName,
      payOnlyInvoices: isUnpaidFlow,
      unpaidOrderIds: ctx.unpaidOrderIds || [],
      requestedInvoiceId: requestedInvoiceId ? Number(requestedInvoiceId) : null
    });

    await prisma.$executeRawUnsafe(
      `INSERT INTO "payment_gateway_sessions"
        ("requestId", "ispId", "credentialId", "gatewaySlug", "gatewayName", "customerId", "customerUsername", "packageId", "packageName", duration, amount, "paymentMode", status, meta, "expiresAt", "createdAt", "updatedAt")
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, 'INITIATED', $13, $14, NOW(), NOW())`,
      requestId,
      Number(req.ispId),
      Number(req.gatewayCredential.id),
      gatewaySlug,
      req.gatewayCredential.gatewayName,
      Number(ctx.customer.id),
      ctx.primaryConnectionUsername || String(lookupValue),
      isUnpaidFlow ? null : (ctx.pkg?.id ? Number(ctx.pkg.id) : null),
      packageName,
      packageDuration,
      expectedAmount,
      paymentMode,
      metaPayload,
      expiresAt
    );

    return res.status(201).json({
      response_code: 0,
      error_code: 'PG_0000',
      response_message: 'INITIATED',
      payment_type: isUnpaidFlow ? 'UNPAID_INVOICE' : 'PACKAGE_RENEWAL',
      request_id: requestId,
      amount: expectedAmount,
      currency: 'NPR',
      expires_at: expiresAt.toISOString(),
      customer: {
        id: ctx.customer.id,
        customer_unique_id: ctx.customer.customerUniqueId,
        name: ctx.fullName,
        username: ctx.primaryConnectionUsername,
        phone: ctx.customer.lead?.phoneNumber || null
      },
      ...(isUnpaidFlow
        ? { unpaid_invoices: ctx.unpaidInvoices || [] }
        : {
            package: {
              package_id: ctx.pkg?.id || null,
              name: packageName,
              duration: packageDuration,
              amount: expectedAmount
            }
          })
    });
  } catch (err) {
    console.error('[paymentGateway.initiatePayment] Error:', err);
    const errCode = err.code === '02' ? 'PG_2002' : err.code === '03' ? 'PG_2003' : 'PG_2001';
    return res.status(err.statusCode || 400).json({
      response_code: 1,
      error_code: errCode,
      response_message: 'INITIATE_FAILED',
      error: err.message || 'Failed to initiate payment'
    });
  }
}

// =============================================================================
// 4. PUBLIC GATEWAY API: CONFIRM / PAYMENT / RECHARGE / RENEW
// =============================================================================
async function confirmPayment(req, res) {
  const prisma = req.prisma;
  try {
    await ensureFinanceSchemaOnce(prisma);
    const body = req.body || {};
    const reqId = body.request_id || body.session_id || null;
    const referenceCode =
      body.reference_code ||
      body.transaction_code ||
      body.transaction_id ||
      body.txn_id ||
      generateRequestId('TXN');
    const gatewaySlug = req.gatewayCredential?.gatewaySlug || 'external';

    let session = null;
    if (reqId) {
      const rows = await prisma.$queryRawUnsafe(
        'SELECT * FROM "payment_gateway_sessions" WHERE "requestId" = $1 AND "ispId" = $2 LIMIT 1',
        String(reqId).trim(),
        Number(req.ispId)
      );
      session = rows?.[0] || null;
      if (!session) {
        return res.status(404).json({
          response_code: 1,
          error_code: 'PG_3002',
          response_message: 'SESSION_NOT_FOUND',
          error: `Initiated payment session "${reqId}" not found`
        });
      }

      if (Number(session.credentialId) !== Number(req.gatewayCredential.id)) {
        return res.status(403).json({
          response_code: 1,
          error_code: 'PG_3004',
          response_message: 'SESSION_CREDENTIAL_MISMATCH',
          error: 'This payment session was initiated by a different gateway credential'
        });
      }

      if (session.status === 'COMPLETED') {
        return res.json({
          response_code: 0,
          error_code: 'PG_0000',
          response_message: 'ALREADY_COMPLETED',
          status: 'COMPLETED',
          request_id: session.requestId,
          reference_code: session.referenceCode,
          amount: Number(session.amount),
          order_id: session.orderId,
          subscription_id: session.subscriptionId,
          gateway: session.gatewaySlug || gatewaySlug,
          gateway_name: session.gatewayName,
          payment_mode: session.paymentMode,
          completed_at: session.completedAt
        });
      }

      if (new Date(session.expiresAt) < new Date()) {
        await prisma
          .$executeRawUnsafe(
            `UPDATE "payment_gateway_sessions" SET status = 'EXPIRED', "updatedAt" = NOW() WHERE id = $1`,
            Number(session.id)
          )
          .catch(() => {});
        return res.status(400).json({
          response_code: 1,
          error_code: 'PG_3003',
          response_message: 'SESSION_EXPIRED',
          error: 'Initiated payment session has expired. Please call /initiate again.'
        });
      }

      if (body.amount !== undefined && body.amount !== null && body.amount !== '') {
        const providedAmt = Number(body.amount);
        if (!isNaN(providedAmt) && Math.abs(providedAmt - Number(session.amount)) > 0.5) {
          return res.status(400).json({
            response_code: 1,
            error_code: 'PG_3001',
            response_message: 'AMOUNT_MISMATCH',
            error: `Initiated amount is NPR ${session.amount}, but received NPR ${providedAmt}`
          });
        }
      }

      let sessionMeta = {};
      try {
        sessionMeta = session.meta ? JSON.parse(session.meta) : {};
      } catch (_) {}

      req.body = {
        ...body,
        username: body.username || session.customerUsername,
        customer_id: body.customer_id || session.customerId,
        package_id: body.package_id || session.packageId,
        invoice_id: body.invoice_id || body.invoiceId || sessionMeta.requestedInvoiceId || null,
        duration: body.duration || session.duration,
        amount: Number(session.amount),
        payment_mode: body.payment_mode || session.paymentMode || req.gatewayCredential.paymentMode,
        transaction_code: String(referenceCode),
        reference_code: String(referenceCode),
        request_id: session.requestId
      };
    } else {
      req.body = {
        ...body,
        payment_mode: body.payment_mode || req.gatewayCredential.paymentMode || 'EXTERNAL',
        transaction_code: String(referenceCode),
        reference_code: String(referenceCode)
      };
    }

    let capturedStatusCode = 200;
    let capturedPayload = null;
    const proxyRes = {
      status(code) {
        capturedStatusCode = code;
        return this;
      },
      json(data) {
        capturedPayload = data;
        return this;
      },
      send(data) {
        capturedPayload = data;
        return this;
      }
    };

    await processPayment(req, proxyRes);

    const isSuccess =
      capturedStatusCode >= 200 &&
      capturedStatusCode < 300 &&
      (capturedPayload?.response_code === 0 || capturedPayload?.response_code === '0' || capturedPayload?.success === true);

    if (session) {
      if (isSuccess) {
        const orderId = capturedPayload?.order_id || capturedPayload?.data?.orderId || null;
        const subId = capturedPayload?.subscription_id || capturedPayload?.data?.subscriptionId || null;
        await prisma
          .$executeRawUnsafe(
            `UPDATE "payment_gateway_sessions" SET status = 'COMPLETED', "referenceCode" = $1, "orderId" = $2, "subscriptionId" = $3, "completedAt" = NOW(), "updatedAt" = NOW() WHERE id = $4`,
            String(referenceCode),
            orderId ? Number(orderId) : null,
            subId ? Number(subId) : null,
            Number(session.id)
          )
          .catch(() => {});
      } else {
        await prisma
          .$executeRawUnsafe(
            `UPDATE "payment_gateway_sessions" SET status = 'FAILED', "referenceCode" = $1, "updatedAt" = NOW() WHERE id = $2`,
            String(referenceCode),
            Number(session.id)
          )
          .catch(() => {});
      }
    } else if (isSuccess) {
      const directReqId = generateRequestId('PGD');
      const custId = capturedPayload?.customer_id || capturedPayload?.customer?.id || 0;
      const custUser = capturedPayload?.username || req.body.username || null;
      const pkgId = capturedPayload?.package_id || req.body.package_id || null;
      const pkgName = capturedPayload?.package_name || capturedPayload?.plan_name || null;
      const amt = Number(capturedPayload?.amount ?? req.body.amount ?? 0);
      const ordId = capturedPayload?.order_id || capturedPayload?.data?.orderId || null;
      await prisma
        .$executeRawUnsafe(
          `INSERT INTO "payment_gateway_sessions"
            ("requestId", "ispId", "credentialId", "gatewaySlug", "gatewayName", "customerId", "customerUsername", "packageId", "packageName", duration, amount, "paymentMode", status, "referenceCode", "orderId", "expiresAt", "completedAt", "createdAt", "updatedAt")
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, 'COMPLETED', $13, $14, NOW(), NOW(), NOW(), NOW())`,
          directReqId,
          Number(req.ispId),
          Number(req.gatewayCredential.id),
          gatewaySlug,
          req.gatewayCredential.gatewayName,
          Number(custId) || 0,
          custUser,
          pkgId ? Number(pkgId) : null,
          pkgName,
          req.body.duration || null,
          isNaN(amt) ? 0 : amt,
          String(req.body.payment_mode || req.gatewayCredential.paymentMode || 'EXTERNAL'),
          String(referenceCode),
          ordId ? Number(ordId) : null
        )
        .catch(() => {});
    }

    if (capturedPayload && typeof capturedPayload === 'object') {
      capturedPayload.gateway = gatewaySlug;
      capturedPayload.gateway_name = req.gatewayCredential.gatewayName;
      capturedPayload.payment_mode = req.body.payment_mode || req.gatewayCredential.paymentMode;
      if (session) capturedPayload.request_id = session.requestId;
      if (!capturedPayload.reference_code) capturedPayload.reference_code = String(referenceCode);
      if (!capturedPayload.error_code) {
        capturedPayload.error_code = isSuccess ? 'PG_0000' : capturedStatusCode === 404 ? 'PG_2002' : 'PG_2001';
      }
    }

    return res.status(capturedStatusCode).json(
      capturedPayload || {
        response_code: 1,
        error_code: 'PG_5000',
        response_message: 'CONFIRM_FAILED',
        error: 'Payment processing failed'
      }
    );
  } catch (err) {
    console.error('[paymentGateway.confirmPayment] Error:', err);
    return res.status(err.statusCode || 500).json({
      response_code: 1,
      error_code: 'PG_5000',
      response_message: 'CONFIRM_FAILED',
      error: err.message || 'Payment confirmation failed'
    });
  }
}

// =============================================================================
// 5. PUBLIC GATEWAY API: STATUS / VALIDATE
// =============================================================================
async function validateOrCheckStatus(req, res) {
  const prisma = req.prisma;
  try {
    await ensureFinanceSchemaOnce(prisma);
    const lookup =
      req.params.reference_code ||
      req.body?.request_id ||
      req.body?.reference_code ||
      req.body?.transaction_code ||
      req.body?.transaction_id ||
      req.query?.request_id ||
      req.query?.reference_code;

    if (!lookup) {
      return res.status(400).json({
        response_code: 1,
        error_code: 'PG_2001',
        response_message: 'BAD_REQUEST',
        error: 'request_id or reference_code is required'
      });
    }

    const cleanLookup = String(lookup).trim();
    const sessionRows = await prisma.$queryRawUnsafe(
      'SELECT * FROM "payment_gateway_sessions" WHERE "ispId" = $1 AND ("requestId" = $2 OR "referenceCode" = $3) ORDER BY id DESC LIMIT 1',
      Number(req.ispId),
      cleanLookup,
      cleanLookup
    );
    const session = sessionRows?.[0];
    if (session) {
      const completed = session.status === 'COMPLETED';
      return res.json({
        response_code: completed ? 0 : 1,
        error_code: completed ? 'PG_0000' : session.status === 'EXPIRED' ? 'PG_3003' : 'PG_3002',
        response_message: session.status,
        status: session.status,
        request_id: session.requestId,
        reference_code: session.referenceCode,
        gateway: session.gatewaySlug || req.gatewayCredential?.gatewaySlug || 'external',
        gateway_name: session.gatewayName,
        payment_mode: session.paymentMode,
        customer_id: Number(session.customerId),
        customer_username: session.customerUsername,
        package_id: session.packageId ? Number(session.packageId) : null,
        package_name: session.packageName,
        duration: session.duration,
        amount: Number(session.amount),
        order_id: session.orderId ? Number(session.orderId) : null,
        completed_at: session.completedAt,
        created_at: session.createdAt
      });
    }

    req.params.transaction_code = cleanLookup;
    return checkStatus(req, res);
  } catch (err) {
    console.error('[paymentGateway.validateOrCheckStatus] Error:', err);
    return res.status(500).json({
      response_code: 1,
      error_code: 'PG_5000',
      response_message: 'INTERNAL_SERVER_ERROR',
      error: err.message || 'Status lookup failed'
    });
  }
}

// =============================================================================
// 6. PORTAL MANAGEMENT APIs: MULTI-CREDENTIAL CRUD (Supports optional :gateway)
// =============================================================================
async function listCredentials(req, res, next) {
  const prisma = req.prisma;
  const ispId = Number(req.ispId);
  const gatewayFilter = req.params?.gateway ? normalizeGatewaySlug(req.params.gateway) : null;

  try {
    await ensureFinanceSchemaOnce(prisma);

    const [credRows, statsRows] = await Promise.all([
      gatewayFilter
        ? prisma.$queryRawUnsafe(
            `SELECT id, "ispId", "gatewaySlug", "gatewayName", "paymentMode", username,
                    ("clientSecretHash" IS NOT NULL) AS "clientSecretConfigured",
                    description, "allowedIps", "isActive", "isBanned", "banReason", "bannedAt", "lastUsedAt", "createdAt", "updatedAt"
             FROM "payment_gateway_credentials"
             WHERE "ispId" = $1 AND "gatewaySlug" = $2
             ORDER BY "createdAt" DESC, id DESC`,
            ispId,
            gatewayFilter
          )
        : prisma.$queryRawUnsafe(
            `SELECT id, "ispId", "gatewaySlug", "gatewayName", "paymentMode", username,
                    ("clientSecretHash" IS NOT NULL) AS "clientSecretConfigured",
                    description, "allowedIps", "isActive", "isBanned", "banReason", "bannedAt", "lastUsedAt", "createdAt", "updatedAt"
             FROM "payment_gateway_credentials"
             WHERE "ispId" = $1
             ORDER BY "createdAt" DESC, id DESC`,
            ispId
          ),
      prisma
        .$queryRawUnsafe(
          `SELECT "credentialId",
                  COUNT(*) AS "totalCount",
                  SUM(CASE WHEN status = 'COMPLETED' THEN 1 ELSE 0 END) AS "completedCount",
                  COALESCE(SUM(CASE WHEN status = 'COMPLETED' THEN amount ELSE 0 END), 0) AS "completedVolume"
           FROM "payment_gateway_sessions"
           WHERE "ispId" = $1
           GROUP BY "credentialId"`,
          ispId
        )
        .catch(() => [])
    ]);

    const statsMap = new Map();
    for (const s of Array.isArray(statsRows) ? statsRows : []) {
      statsMap.set(Number(s.credentialId), {
        totalCount: Number(s.totalCount || 0),
        completedCount: Number(s.completedCount || 0),
        completedVolume: Math.round(Number(s.completedVolume || 0) * 100) / 100
      });
    }

    const credentials = (Array.isArray(credRows) ? credRows : []).map((c) => {
      const slug = normalizeGatewaySlug(c.gatewaySlug || c.gatewayName || 'external');
      return {
        id: Number(c.id),
        ispId: Number(c.ispId),
        gatewaySlug: slug,
        gatewayName: c.gatewayName,
        paymentMode: c.paymentMode,
        username: c.username,
        clientSecretConfigured: Boolean(c.clientSecretConfigured),
        description: c.description || '',
        allowedIps: c.allowedIps || '',
        isActive: Boolean(c.isActive),
        isBanned: Boolean(c.isBanned),
        banReason: c.banReason || null,
        bannedAt: c.bannedAt || null,
        lastUsedAt: c.lastUsedAt || null,
        createdAt: c.createdAt,
        updatedAt: c.updatedAt,
        stats: statsMap.get(Number(c.id)) || { totalCount: 0, completedCount: 0, completedVolume: 0 }
      };
    });

    return res.json({
      success: true,
      ispId,
      gateway: gatewayFilter,
      data: credentials
    });
  } catch (err) {
    return next(err);
  }
}

async function createCredential(req, res, next) {
  const prisma = req.prisma;
  const ispId = Number(req.ispId);
  const {
    gatewaySlug: bodySlug,
    gateway: bodyGateway,
    gatewayName,
    paymentMode,
    username,
    password,
    clientSecret = '',
    description = '',
    allowedIps = '',
    isActive = true
  } = req.body || {};

  try {
    await ensureFinanceSchemaOnce(prisma);

    const rawSlugInput = req.params?.gateway || bodySlug || bodyGateway || gatewayName || '';
    const cleanSlug = normalizeGatewaySlug(rawSlugInput);
    const cleanName = String(gatewayName || rawSlugInput || '').trim();
    const cleanUser = String(username || '').trim();
    const cleanPass = String(password || '').trim();
    const cleanMode = String(paymentMode || cleanSlug || 'EXTERNAL').trim().toUpperCase().slice(0, 60);

    if (!cleanSlug || cleanSlug.length < 2) {
      return res.status(400).json({
        error: 'Valid gateway slug is required (e.g. prabhupay, imepay, fonepay, connectips, khalti).'
      });
    }
    if (RESERVED_GATEWAY_SLUGS.has(cleanSlug)) {
      return res.status(400).json({
        error: `"${cleanSlug}" is a reserved route keyword. Please choose a gateway slug such as prabhupay, imepay, fonepay, or khalti.`
      });
    }
    if (!cleanName) {
      return res.status(400).json({ error: 'Gateway name is required (e.g. Prabhu Pay, IME Pay, ConnectIPS)' });
    }
    if (!cleanUser || cleanUser.length < 3) {
      return res.status(400).json({ error: 'Username must be at least 3 characters' });
    }
    if (!/^[a-zA-Z0-9._@-]+$/.test(cleanUser)) {
      return res.status(400).json({ error: 'Username may only contain letters, numbers, dots, underscores, @, and hyphens' });
    }
    if (!cleanPass || cleanPass.length < 6) {
      return res.status(400).json({ error: 'Password must be at least 6 characters' });
    }

    const existing = await prisma.$queryRawUnsafe(
      'SELECT id FROM "payment_gateway_credentials" WHERE username = $1 LIMIT 1',
      cleanUser
    );
    if (existing?.length > 0) {
      return res.status(409).json({ error: `Username "${cleanUser}" is already in use. Please choose another unique username.` });
    }

    const passwordHash = await bcrypt.hash(cleanPass, 10);
    const clientSecretHash =
      clientSecret && String(clientSecret).trim()
        ? await bcrypt.hash(String(clientSecret).trim(), 10)
        : null;

    await prisma.$executeRawUnsafe(
      `INSERT INTO "payment_gateway_credentials"
        ("ispId", "gatewaySlug", "gatewayName", "paymentMode", username, "passwordHash", "clientSecretHash", description, "allowedIps", "isActive", "isBanned", "createdById", "createdAt", "updatedAt")
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 0, $11, NOW(), NOW())`,
      ispId,
      cleanSlug,
      cleanName.slice(0, 120),
      cleanMode,
      cleanUser.slice(0, 120),
      passwordHash,
      clientSecretHash,
      description ? String(description).trim() : null,
      allowedIps ? String(allowedIps).trim() : null,
      isActive ? 1 : 0,
      req.user?.id ? Number(req.user.id) : null
    );

    const createdRows = await prisma.$queryRawUnsafe(
      'SELECT id, "ispId", "gatewaySlug", "gatewayName", "paymentMode", username, description, "allowedIps", "isActive", "isBanned", "createdAt" FROM "payment_gateway_credentials" WHERE username = $1 LIMIT 1',
      cleanUser
    );

    await logAudit(
      prisma,
      req.user?.id,
      'PAYMENT_GATEWAY_CREDENTIAL_CREATED',
      { ispId, gatewaySlug: cleanSlug, gatewayName: cleanName, username: cleanUser, paymentMode: cleanMode },
      req
    ).catch(() => {});

    return res.status(201).json({
      success: true,
      message: `Credential "${cleanUser}" created for /api/paymentgateway/${cleanSlug}/* (auto-mapped to ISP #${ispId}).`,
      data: createdRows?.[0] || null
    });
  } catch (err) {
    return next(err);
  }
}

async function updateCredential(req, res, next) {
  const prisma = req.prisma;
  const ispId = Number(req.ispId);
  const id = Number(req.params.id);

  try {
    await ensureFinanceSchemaOnce(prisma);
    if (isNaN(id)) return res.status(400).json({ error: 'Invalid credential ID' });

    const rows = await prisma.$queryRawUnsafe(
      'SELECT * FROM "payment_gateway_credentials" WHERE id = $1 AND "ispId" = $2 LIMIT 1',
      id,
      ispId
    );
    const existing = rows?.[0];
    if (!existing) return res.status(404).json({ error: 'Credential not found' });

    const {
      gatewaySlug,
      gateway,
      gatewayName,
      paymentMode,
      username,
      password,
      clientSecret,
      clearClientSecret,
      description,
      allowedIps,
      isActive
    } = req.body || {};

    const nextSlug =
      gatewaySlug !== undefined || gateway !== undefined
        ? normalizeGatewaySlug(gatewaySlug ?? gateway)
        : normalizeGatewaySlug(existing.gatewaySlug || existing.gatewayName || 'external');
    const nextName = gatewayName !== undefined ? String(gatewayName).trim() : existing.gatewayName;
    const nextMode = paymentMode !== undefined ? String(paymentMode).trim().toUpperCase().slice(0, 60) : existing.paymentMode;
    const nextUser = username !== undefined ? String(username).trim() : existing.username;
    const nextDesc = description !== undefined ? (String(description).trim() || null) : existing.description;
    const nextIps = allowedIps !== undefined ? (String(allowedIps).trim() || null) : existing.allowedIps;
    const nextActive = isActive !== undefined ? (isActive ? 1 : 0) : (existing.isActive ? 1 : 0);

    if (!nextSlug || nextSlug.length < 2) {
      return res.status(400).json({ error: 'Valid gateway slug is required (e.g. prabhupay, imepay, khalti)' });
    }
    if (RESERVED_GATEWAY_SLUGS.has(nextSlug)) {
      return res.status(400).json({ error: `"${nextSlug}" is a reserved route keyword.` });
    }
    if (!nextName) return res.status(400).json({ error: 'Gateway name cannot be empty' });
    if (!nextUser || nextUser.length < 3 || !/^[a-zA-Z0-9._@-]+$/.test(nextUser)) {
      return res.status(400).json({ error: 'Valid username (min 3 alphanumeric/._@- chars) is required' });
    }

    if (nextUser !== existing.username) {
      const dup = await prisma.$queryRawUnsafe(
        'SELECT id FROM "payment_gateway_credentials" WHERE username = $1 AND id <> $2 LIMIT 1',
        nextUser,
        id
      );
      if (dup?.length > 0) {
        return res.status(409).json({ error: `Username "${nextUser}" is already in use.` });
      }
    }

    let nextPasswordHash = existing.passwordHash;
    let shouldRevokeTokens = false;
    if (password !== undefined && String(password).trim() !== '') {
      if (String(password).trim().length < 6) {
        return res.status(400).json({ error: 'New password must be at least 6 characters' });
      }
      nextPasswordHash = await bcrypt.hash(String(password).trim(), 10);
      shouldRevokeTokens = true;
    }

    let nextSecretHash = existing.clientSecretHash;
    if (clearClientSecret === true) {
      nextSecretHash = null;
    } else if (clientSecret !== undefined && String(clientSecret).trim() !== '') {
      nextSecretHash = await bcrypt.hash(String(clientSecret).trim(), 10);
    }

    if (!nextActive || nextSlug !== existing.gatewaySlug) shouldRevokeTokens = true;

    await prisma.$executeRawUnsafe(
      `UPDATE "payment_gateway_credentials"
       SET "gatewaySlug" = $1, "gatewayName" = $2, "paymentMode" = $3, username = $4, "passwordHash" = $5, "clientSecretHash" = $6, description = $7, "allowedIps" = $8, "isActive" = $9, "updatedAt" = NOW()
       WHERE id = $10 AND "ispId" = $11`,
      nextSlug,
      nextName.slice(0, 120),
      nextMode,
      nextUser.slice(0, 120),
      nextPasswordHash,
      nextSecretHash,
      nextDesc,
      nextIps,
      nextActive,
      id,
      ispId
    );

    if (shouldRevokeTokens) {
      await prisma
        .$executeRawUnsafe('UPDATE "payment_gateway_tokens" SET "isRevoked" = TRUE WHERE "credentialId" = $1', id)
        .catch(() => {});
    }

    await logAudit(
      prisma,
      req.user?.id,
      'PAYMENT_GATEWAY_CREDENTIAL_UPDATED',
      { credentialId: id, gatewaySlug: nextSlug, gatewayName: nextName, username: nextUser, isActive: Boolean(nextActive) },
      req
    ).catch(() => {});

    return res.json({
      success: true,
      message: `Credential "${nextUser}" (/api/paymentgateway/${nextSlug}/*) updated successfully.`
    });
  } catch (err) {
    return next(err);
  }
}

async function banCredential(req, res, next) {
  const prisma = req.prisma;
  const ispId = Number(req.ispId);
  const id = Number(req.params.id);
  const banReason = String(req.body?.reason || req.body?.banReason || 'Banned by administrator').trim().slice(0, 255);

  try {
    await ensureFinanceSchemaOnce(prisma);
    if (isNaN(id)) return res.status(400).json({ error: 'Invalid credential ID' });

    const rows = await prisma.$queryRawUnsafe(
      'SELECT id, username, "gatewaySlug", "gatewayName" FROM "payment_gateway_credentials" WHERE id = $1 AND "ispId" = $2 LIMIT 1',
      id,
      ispId
    );
    if (!rows?.length) return res.status(404).json({ error: 'Credential not found' });

    await prisma.$executeRawUnsafe(
      'UPDATE "payment_gateway_credentials" SET "isBanned" = 1, "banReason" = $1, "bannedAt" = NOW(), "updatedAt" = NOW() WHERE id = $2 AND "ispId" = $3',
      banReason,
      id,
      ispId
    );
    await prisma.$executeRawUnsafe(
      'UPDATE "payment_gateway_tokens" SET "isRevoked" = TRUE WHERE "credentialId" = $1',
      id
    );

    await logAudit(
      prisma,
      req.user?.id,
      'PAYMENT_GATEWAY_CREDENTIAL_BANNED',
      { credentialId: id, username: rows[0].username, gatewaySlug: rows[0].gatewaySlug, banReason },
      req
    ).catch(() => {});

    return res.json({
      success: true,
      message: `Credential "${rows[0].username}" has been banned and all active tokens were revoked.`
    });
  } catch (err) {
    return next(err);
  }
}

async function unbanCredential(req, res, next) {
  const prisma = req.prisma;
  const ispId = Number(req.ispId);
  const id = Number(req.params.id);

  try {
    await ensureFinanceSchemaOnce(prisma);
    if (isNaN(id)) return res.status(400).json({ error: 'Invalid credential ID' });

    const rows = await prisma.$queryRawUnsafe(
      'SELECT id, username FROM "payment_gateway_credentials" WHERE id = $1 AND "ispId" = $2 LIMIT 1',
      id,
      ispId
    );
    if (!rows?.length) return res.status(404).json({ error: 'Credential not found' });

    await prisma.$executeRawUnsafe(
      'UPDATE "payment_gateway_credentials" SET "isBanned" = 0, "banReason" = NULL, "bannedAt" = NULL, "updatedAt" = NOW() WHERE id = $1 AND "ispId" = $2',
      id,
      ispId
    );

    await logAudit(
      prisma,
      req.user?.id,
      'PAYMENT_GATEWAY_CREDENTIAL_UNBANNED',
      { credentialId: id, username: rows[0].username },
      req
    ).catch(() => {});

    return res.json({
      success: true,
      message: `Credential "${rows[0].username}" has been unbanned.`
    });
  } catch (err) {
    return next(err);
  }
}

async function deleteCredential(req, res, next) {
  const prisma = req.prisma;
  const ispId = Number(req.ispId);
  const id = Number(req.params.id);

  try {
    await ensureFinanceSchemaOnce(prisma);
    if (isNaN(id)) return res.status(400).json({ error: 'Invalid credential ID' });

    const rows = await prisma.$queryRawUnsafe(
      'SELECT id, username, "gatewayName" FROM "payment_gateway_credentials" WHERE id = $1 AND "ispId" = $2 LIMIT 1',
      id,
      ispId
    );
    if (!rows?.length) return res.status(404).json({ error: 'Credential not found' });

    await prisma.$executeRawUnsafe('DELETE FROM "payment_gateway_tokens" WHERE "credentialId" = $1', id);
    await prisma.$executeRawUnsafe('DELETE FROM "payment_gateway_credentials" WHERE id = $1 AND "ispId" = $2', id, ispId);

    await logAudit(
      prisma,
      req.user?.id,
      'PAYMENT_GATEWAY_CREDENTIAL_DELETED',
      { credentialId: id, username: rows[0].username, gatewayName: rows[0].gatewayName },
      req
    ).catch(() => {});

    return res.json({
      success: true,
      message: `Credential "${rows[0].username}" deleted permanently.`
    });
  } catch (err) {
    return next(err);
  }
}

async function listGatewaySessions(req, res, next) {
  const prisma = req.prisma;
  const ispId = Number(req.ispId);
  const gatewayFilter = req.params?.gateway ? normalizeGatewaySlug(req.params.gateway) : null;
  const credentialId = req.query.credentialId ? Number(req.query.credentialId) : null;
  const status = req.query.status ? String(req.query.status).trim().toUpperCase() : null;
  const limit = Math.min(200, Math.max(10, parseInt(req.query.limit, 10) || 50));

  try {
    await ensureFinanceSchemaOnce(prisma);
    const rows = await prisma.$queryRawUnsafe(
      'SELECT * FROM "payment_gateway_sessions" WHERE "ispId" = $1 ORDER BY "createdAt" DESC, id DESC LIMIT 500',
      ispId
    );

    const filtered = (Array.isArray(rows) ? rows : [])
      .filter((r) => {
        if (gatewayFilter && normalizeGatewaySlug(r.gatewaySlug || r.gatewayName) !== gatewayFilter) return false;
        if (credentialId && !isNaN(credentialId) && Number(r.credentialId) !== credentialId) return false;
        if (status && status !== 'ALL' && String(r.status).toUpperCase() !== status) return false;
        return true;
      })
      .slice(0, limit)
      .map((r) => ({
        id: Number(r.id),
        requestId: r.requestId,
        credentialId: Number(r.credentialId),
        gatewaySlug: normalizeGatewaySlug(r.gatewaySlug || r.gatewayName || 'external'),
        gatewayName: r.gatewayName,
        customerId: Number(r.customerId),
        customerUsername: r.customerUsername,
        packageId: r.packageId ? Number(r.packageId) : null,
        packageName: r.packageName,
        duration: r.duration,
        amount: Number(r.amount),
        paymentMode: r.paymentMode,
        status: r.status,
        referenceCode: r.referenceCode,
        orderId: r.orderId ? Number(r.orderId) : null,
        expiresAt: r.expiresAt,
        completedAt: r.completedAt,
        createdAt: r.createdAt
      }));

    return res.json({ success: true, data: filtered });
  } catch (err) {
    return next(err);
  }
}

// =============================================================================
// 7. DYNAMIC POSTMAN COLLECTION DOWNLOAD FOR /api/paymentgateway/:gateway/*
// =============================================================================
function buildPostmanCollection({
  baseUrl,
  ispName,
  ispId,
  gatewaySlug,
  username,
  gatewayName,
  paymentMode,
  sampleCustomer
}) {
  const slug = normalizeGatewaySlug(gatewaySlug || 'prabhupay') || 'prabhupay';
  const gwTitle = String(gatewayName || slug).trim();
  const modeUpper = String(paymentMode || slug).trim().toUpperCase();
  return {
    info: {
      name: `${ispName || 'ISP'} - ${gwTitle} Payment Gateway API`,
      description: [
        `Custom Postman Collection generated for ${gwTitle} (Gateway Slug: /${slug}).`,
        `Endpoints: ${baseUrl || 'https://cms.arrownet.com.np'}/api/paymentgateway/${slug}/*`,
        ``,
        `Auto ISP Resolution: Credential "${username || `${slug}_user`}" automatically resolves to ISP #${ispId || 1}. No ISP ID header is required.`,
        `Gateway Validation: URL slug "${slug}" is strictly matched against this credential's assigned gateway (returns PG_1008 GATEWAY_MISMATCH if called on another gateway path).`,
        ``,
        `Standardized Error Codes (error_code):`,
        `- PG_0000: Success / Initiated / Already Completed`,
        `- PG_1001: Invalid Credentials (username, password, or client_secret) [401]`,
        `- PG_1002: Credential Banned (tokens revoked) [403]`,
        `- PG_1003: Credential Disabled [401]`,
        `- PG_1004: Unauthorized / Missing Authorization Header [401]`,
        `- PG_1005: Invalid or Expired Token [401]`,
        `- PG_1006: Token Revoked [401]`,
        `- PG_1007: IP Not Allowed [403]`,
        `- PG_1008: Gateway Path Mismatch [403]`,
        `- PG_2001: Bad Request / Missing Required Fields [400]`,
        `- PG_2002: Customer Not Found in ISP [404]`,
        `- PG_2003: No Online-Enabled Package Configured [404]`,
        `- PG_3001: Amount Mismatch [400]`,
        `- PG_3002: Payment Session Not Found [404]`,
        `- PG_3003: Payment Session Expired [400]`,
        `- PG_3004: Session Credential Mismatch [403]`,
        `- PG_5000: Internal Server Error [500]`
      ].join('\n'),
      schema: 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json'
    },
    variable: [
      { key: 'base_url', value: baseUrl || 'https://cms.arrownet.com.np' },
      { key: 'gateway', value: slug },
      { key: 'username', value: username || `${slug}_user` },
      { key: 'password', value: 'REPLACE_WITH_CREDENTIAL_PASSWORD' },
      { key: 'client_secret', value: '' },
      { key: 'access_token', value: '' },
      { key: 'refresh_token', value: '' },
      { key: 'customer_username', value: sampleCustomer || 'customer_pppoe_username' },
      { key: 'package_id', value: '' },
      { key: 'amount', value: '' },
      { key: 'payment_mode', value: modeUpper },
      { key: 'request_id', value: '' },
      { key: 'reference_code', value: `${modeUpper.slice(0, 6)}-TEST-0001` }
    ],
    item: [
      {
        name: `1. ${gwTitle} - Get Access Token (Auto ISP Resolve)`,
        event: [
          {
            listen: 'test',
            script: {
              type: 'text/javascript',
              exec: [
                'const res = pm.response.json();',
                'pm.test("Status is 200 and PG_0000 access_token returned", function () {',
                '  pm.response.to.have.status(200);',
                '  pm.expect(res.error_code).to.eql("PG_0000");',
                '  pm.expect(res.access_token).to.be.a("string");',
                '});',
                'if (res.access_token) pm.collectionVariables.set("access_token", res.access_token);',
                'if (res.refresh_token) pm.collectionVariables.set("refresh_token", res.refresh_token);',
                'if (res.payment_mode) pm.collectionVariables.set("payment_mode", res.payment_mode);'
              ]
            }
          }
        ],
        request: {
          method: 'POST',
          header: [{ key: 'Content-Type', value: 'application/json' }],
          body: {
            mode: 'raw',
            raw: JSON.stringify(
              {
                grant_type: 'password',
                username: '{{username}}',
                password: '{{password}}'
              },
              null,
              2
            )
          },
          url: {
            raw: '{{base_url}}/api/paymentgateway/{{gateway}}/access-token',
            host: ['{{base_url}}'],
            path: ['api', 'paymentgateway', '{{gateway}}', 'access-token']
          }
        }
      },
      {
        name: `1b. ${gwTitle} - Refresh Access Token`,
        event: [
          {
            listen: 'test',
            script: {
              type: 'text/javascript',
              exec: [
                'const res = pm.response.json();',
                'if (res.access_token) pm.collectionVariables.set("access_token", res.access_token);',
                'if (res.refresh_token) pm.collectionVariables.set("refresh_token", res.refresh_token);'
              ]
            }
          }
        ],
        request: {
          method: 'POST',
          header: [{ key: 'Content-Type', value: 'application/json' }],
          body: {
            mode: 'raw',
            raw: JSON.stringify(
              {
                grant_type: 'refresh_token',
                refresh_token: '{{refresh_token}}'
              },
              null,
              2
            )
          },
          url: {
            raw: '{{base_url}}/api/paymentgateway/{{gateway}}/access-token',
            host: ['{{base_url}}'],
            path: ['api', 'paymentgateway', '{{gateway}}', 'access-token']
          }
        }
      },
      {
        name: `2. ${gwTitle} - Customer Inquiry (Online Packages)`,
        event: [
          {
            listen: 'test',
            script: {
              type: 'text/javascript',
              exec: [
                'const res = pm.response.json();',
                'pm.test("Customer found", function () {',
                '  pm.response.to.have.status(200);',
                '});',
                'const pkgs = res.available_packages || res.packages || res.properties?.available_packages || [];',
                'if (pkgs.length > 0) {',
                '  pm.collectionVariables.set("package_id", String(pkgs[0].package_id || pkgs[0].id || ""));',
                '  pm.collectionVariables.set("amount", String(pkgs[0].price || pkgs[0].amount || res.amount || ""));',
                '} else if (res.amount !== undefined) {',
                '  pm.collectionVariables.set("amount", String(res.amount));',
                '}'
              ]
            }
          }
        ],
        request: {
          method: 'POST',
          header: [
            { key: 'Content-Type', value: 'application/json' },
            { key: 'Authorization', value: 'Bearer {{access_token}}' }
          ],
          body: {
            mode: 'raw',
            raw: JSON.stringify({ username: '{{customer_username}}' }, null, 2)
          },
          url: {
            raw: '{{base_url}}/api/paymentgateway/{{gateway}}/inquiry',
            host: ['{{base_url}}'],
            path: ['api', 'paymentgateway', '{{gateway}}', 'inquiry']
          }
        }
      },
      {
        name: `3. ${gwTitle} - Initiate Payment / Recharge Session`,
        event: [
          {
            listen: 'test',
            script: {
              type: 'text/javascript',
              exec: [
                'const res = pm.response.json();',
                'pm.test("Payment initiated (PG_0000)", function () {',
                '  pm.response.to.have.status(201);',
                '  pm.expect(res.error_code).to.eql("PG_0000");',
                '  pm.expect(res.request_id).to.be.a("string");',
                '});',
                'if (res.request_id) pm.collectionVariables.set("request_id", res.request_id);',
                'if (res.amount !== undefined) pm.collectionVariables.set("amount", String(res.amount));',
                `pm.collectionVariables.set("reference_code", "${modeUpper.slice(0, 6)}-" + Date.now());`
              ]
            }
          }
        ],
        request: {
          method: 'POST',
          header: [
            { key: 'Content-Type', value: 'application/json' },
            { key: 'Authorization', value: 'Bearer {{access_token}}' }
          ],
          body: {
            mode: 'raw',
            raw: JSON.stringify(
              {
                username: '{{customer_username}}',
                package_id: '{{package_id}}',
                payment_mode: '{{payment_mode}}'
              },
              null,
              2
            )
          },
          url: {
            raw: '{{base_url}}/api/paymentgateway/{{gateway}}/initiate',
            host: ['{{base_url}}'],
            path: ['api', 'paymentgateway', '{{gateway}}', 'initiate']
          }
        }
      },
      {
        name: `4. ${gwTitle} - Confirm & Validate Payment (Recharge / Renew)`,
        event: [
          {
            listen: 'test',
            script: {
              type: 'text/javascript',
              exec: [
                'const res = pm.response.json();',
                'pm.test("Payment confirmed & subscription renewed", function () {',
                '  pm.response.to.have.status(200);',
                '  pm.expect(res.error_code).to.eql("PG_0000");',
                '});'
              ]
            }
          }
        ],
        request: {
          method: 'POST',
          header: [
            { key: 'Content-Type', value: 'application/json' },
            { key: 'Authorization', value: 'Bearer {{access_token}}' }
          ],
          body: {
            mode: 'raw',
            raw: JSON.stringify(
              {
                request_id: '{{request_id}}',
                reference_code: '{{reference_code}}',
                amount: '{{amount}}',
                payment_mode: '{{payment_mode}}'
              },
              null,
              2
            )
          },
          url: {
            raw: '{{base_url}}/api/paymentgateway/{{gateway}}/confirm',
            host: ['{{base_url}}'],
            path: ['api', 'paymentgateway', '{{gateway}}', 'confirm']
          }
        }
      },
      {
        name: `5. ${gwTitle} - Direct One-Step Recharge / Renew`,
        request: {
          method: 'POST',
          header: [
            { key: 'Content-Type', value: 'application/json' },
            { key: 'Authorization', value: 'Bearer {{access_token}}' }
          ],
          body: {
            mode: 'raw',
            raw: JSON.stringify(
              {
                username: '{{customer_username}}',
                package_id: '{{package_id}}',
                amount: '{{amount}}',
                reference_code: `${modeUpper.slice(0, 6)}-DIRECT-{{$timestamp}}`,
                payment_mode: '{{payment_mode}}'
              },
              null,
              2
            )
          },
          url: {
            raw: '{{base_url}}/api/paymentgateway/{{gateway}}/recharge',
            host: ['{{base_url}}'],
            path: ['api', 'paymentgateway', '{{gateway}}', 'recharge']
          }
        }
      },
      {
        name: `6. ${gwTitle} - Validate / Check Transaction Status`,
        request: {
          method: 'POST',
          header: [
            { key: 'Content-Type', value: 'application/json' },
            { key: 'Authorization', value: 'Bearer {{access_token}}' }
          ],
          body: {
            mode: 'raw',
            raw: JSON.stringify(
              {
                request_id: '{{request_id}}',
                reference_code: '{{reference_code}}'
              },
              null,
              2
            )
          },
          url: {
            raw: '{{base_url}}/api/paymentgateway/{{gateway}}/validate',
            host: ['{{base_url}}'],
            path: ['api', 'paymentgateway', '{{gateway}}', 'validate']
          }
        }
      }
    ]
  };
}

async function downloadPostmanCollection(req, res, next) {
  const prisma = req.prisma;
  const ispId = Number(req.ispId);
  const credentialId = req.query.credentialId ? Number(req.query.credentialId) : null;
  const routeGateway = req.params?.gateway ? normalizeGatewaySlug(req.params.gateway) : null;

  try {
    await ensureFinanceSchemaOnce(prisma);
    const baseUrl = getRequestBaseUrl(req).replace(/\/+$/, '');

    const [isp, sampleConn, credRows] = await Promise.all([
      prisma.iSP.findUnique({ where: { id: ispId }, select: { companyName: true } }),
      prisma.connectionUser.findFirst({
        where: { ispId, isDeleted: false, isActive: true },
        select: { username: true }
      }),
      credentialId
        ? prisma.$queryRawUnsafe(
            'SELECT username, "gatewaySlug", "gatewayName", "paymentMode" FROM "payment_gateway_credentials" WHERE id = $1 AND "ispId" = $2 LIMIT 1',
            credentialId,
            ispId
          )
        : routeGateway
          ? prisma.$queryRawUnsafe(
              'SELECT username, "gatewaySlug", "gatewayName", "paymentMode" FROM "payment_gateway_credentials" WHERE "ispId" = $1 AND "gatewaySlug" = $2 ORDER BY id DESC LIMIT 1',
              ispId,
              routeGateway
            )
          : prisma.$queryRawUnsafe(
              'SELECT username, "gatewaySlug", "gatewayName", "paymentMode" FROM "payment_gateway_credentials" WHERE "ispId" = $1 ORDER BY id DESC LIMIT 1',
              ispId
            )
    ]);

    const cred = credRows?.[0] || null;
    const slug = normalizeGatewaySlug(cred?.gatewaySlug || routeGateway || 'prabhupay') || 'prabhupay';
    const collection = buildPostmanCollection({
      baseUrl,
      ispName: isp?.companyName || `ISP #${ispId}`,
      ispId,
      gatewaySlug: slug,
      username: cred?.username || `${slug}_isp${ispId}`,
      gatewayName: cred?.gatewayName || slug,
      paymentMode: cred?.paymentMode || slug.toUpperCase(),
      sampleCustomer: sampleConn?.username || 'customer_username'
    });

    const safeFileName = `${(cred?.gatewayName || slug).replace(/[^a-zA-Z0-9_-]+/g, '_')}_Payment_Gateway_Postman_Collection.json`;
    res.setHeader('Content-Type', 'application/json');
    res.setHeader('Content-Disposition', `attachment; filename="${safeFileName}"`);
    return res.send(JSON.stringify(collection, null, 2));
  } catch (err) {
    return next(err);
  }
}

module.exports = {
  getAccessToken,
  inquiry,
  initiatePayment,
  confirmPayment,
  validateOrCheckStatus,
  listCredentials,
  createCredential,
  updateCredential,
  banCredential,
  unbanCredential,
  deleteCredential,
  listGatewaySessions,
  downloadPostmanCollection,
  buildPostmanCollection
};
