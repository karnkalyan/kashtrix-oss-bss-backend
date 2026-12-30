const jwt = require('jsonwebtoken');
const bcrypt = require('bcrypt');
const crypto = require('crypto');
const prisma = require('../../prisma/client');
const { OAuth2Client } = require('google-auth-library');
const { sendMail } = require('../utils/mailHelper');
const { renderTemplate, textToHtml } = require('../utils/templateHelper');
const { getRequestBaseUrl } = require('../utils/requestBaseUrl');
const { enqueueJob } = require('../utils/backgroundQueue');
const { serializeAuthUser } = require('../utils/permissionHelper');
const createRateLimit = require('../middlewares/rateLimit');
const { isIpAllowedByWhitelist, checkIspIpWhitelist } = require('../utils/ipWhitelistHelper');

const loginAttemptBuckets = new Map();
setInterval(() => {
  const now = Date.now();
  for (const [k, b] of loginAttemptBuckets.entries()) {
    if (b.resetAt <= now) loginAttemptBuckets.delete(k);
  }
}, 60000).unref?.();

function checkLoginRateLimit(key, maxAttempts = 5, windowMs = 60000) {
  const now = Date.now();
  const cur = loginAttemptBuckets.get(key);
  if (!cur || cur.resetAt <= now) {
    loginAttemptBuckets.set(key, { count: 1, resetAt: now + windowMs });
    return true;
  }
  cur.count += 1;
  return cur.count <= maxAttempts;
}

async function enforceLoginSecurityPolicies(req, res, user, identifier) {
  const clientIp = createRateLimit.getClientIp(req);
  const ispId = user?.ispId;

  const settingsRows = ispId
    ? await prisma.iSPSettings.findMany({
        where: {
          ispId: Number(ispId),
          key: { in: ['maxLoginAttempts', 'loginIpWhitelistEnabled', 'loginIpWhitelist'] }
        }
      }).catch(() => [])
    : [];
  const settingsMap = Object.fromEntries(settingsRows.map(r => [r.key, r.value]));

  // 1. Per-account + per-IP 1-minute rate limit
  const maxPerMin = Math.max(1, parseInt(settingsMap.maxLoginAttempts, 10) || 5);
  const acctKey = `acct:${ispId || 0}:${String(identifier || user?.email || '').trim().toLowerCase()}`;
  if (!checkLoginRateLimit(acctKey, maxPerMin, 60000)) {
    res.status(429).json({
      error: `Too many login attempts (${maxPerMin}/min limit). Please wait 1 minute and try again.`
    });
    return false;
  }

  // 2. IP / Network Whitelist (disabled by default -> allow all; when enabled -> allow whitelisted IPs/CIDRs only)
  const whitelistEnabled = String(settingsMap.loginIpWhitelistEnabled || 'false').toLowerCase() === 'true';
  console.log(`[AUTH SECURITY] Login IP check user=${user?.email} clientIp=${clientIp} xff=${req.headers?.['x-forwarded-for'] || ''} xreal=${req.headers?.['x-real-ip'] || ''} req.ip=${req.ip} whitelistEnabled=${whitelistEnabled}`);
  if (whitelistEnabled) {
    if (!isIpAllowedByWhitelist(clientIp, settingsMap.loginIpWhitelist)) {
      console.warn(`[AUTH SECURITY] Blocked login from non-whitelisted IP ${clientIp} for ${user?.email}`);
      res.status(403).json({
        error: 'Your IP address is not authorized.'
      });
      return false;
    }
  }

  return true;
}

// --- CONFIGURATION ---
const ACCESS_SECRET = process.env.ACCESS_SECRET || 'IspMainAdminPanel123@!23';
const REFRESH_SECRET = process.env.REFRESH_SECRET || 'ispMainAdminPanelRefresh123';
const ACCESS_EXPIRES = '55m';
const REFRESH_EXPIRES = '30d';

const GOOGLE_CLIENT_ID = process.env.GOOGLE_CLIENT_ID;
const client = new OAuth2Client(GOOGLE_CLIENT_ID);

// --- JWT HELPER FUNCTIONS ---
function signAccessToken(userId, ispId) {
  return jwt.sign({ userId, ispId }, ACCESS_SECRET, { expiresIn: ACCESS_EXPIRES });
}

function signRefreshToken(userId) {
  return jwt.sign({ userId }, REFRESH_SECRET, { expiresIn: REFRESH_EXPIRES });
}

function generateTemporaryPassword() {
  return crypto.randomBytes(9).toString('base64url');
}

// --- REUSABLE LOGIN HELPER ---
async function issueTokensAndSetCookies(req, res, user, rememberMe = true) {
  // Update last login
  await prisma.user.update({
    where: { id: user.id },
    data: { lastLogin: new Date() }
  });

  const ispId = user.ispId;
  if (!ispId) return res.status(500).json({ error: 'User not associated with an ISP.' });

  const accessToken = signAccessToken(user.id, ispId);
  const refreshToken = signRefreshToken(user.id);

  const commonOptions = {
    httpOnly: true,
    secure: process.env.NODE_ENV === 'production',
    sameSite: 'Lax',
    path: '/',
  };

  // Set access token
  res.cookie('access_token', accessToken, {
    ...commonOptions,
    maxAge: 1000 * 60 * 15 // 15 minutes
  });

  // Set refresh token
  const refreshTokenOptions = { ...commonOptions };
  if (rememberMe) {
    refreshTokenOptions.maxAge = 1000 * 60 * 60 * 24 * 30; // 30 days
  }
  res.cookie('refresh_token', refreshToken, refreshTokenOptions);

  const safeUser = serializeAuthUser(user);
  res.json({
    message: 'Logged in successfully',
    accessToken,
    user: { ...safeUser, ispId }
  });
}

// --- CONTROLLER FUNCTIONS ---

const LOGIN_USER_INCLUDE = {
  role: { include: { permissions: true } },
  userPermissions: { include: { permission: true } },
  userBranches: { include: { branch: true } },
  branch: true
};

function getPhoneLoginCandidates(identifier) {
  const digits = String(identifier || '').replace(/\D/g, '');
  if (digits.length < 7) return [];

  const localNumber = digits.length > 10 ? digits.slice(-10) : digits;
  return [...new Set([
    String(identifier).trim(),
    digits,
    localNumber,
    `977${localNumber}`,
    `+977${localNumber}`
  ])];
}

async function findUserByLoginIdentifier(identifier) {
  const normalized = String(identifier || '').trim().toLowerCase();
  if (!normalized) return null;

  const directEmails = [normalized];
  if (!normalized.includes('@')) directEmails.push(`${normalized.replace(/\s+/g, '')}@customer.local`);

  const directUser = await prisma.user.findFirst({
    where: { email: { in: [...new Set(directEmails)] }, isDeleted: false },
    include: LOGIN_USER_INCLUDE
  });
  if (directUser) return directUser;

  const phoneCandidates = getPhoneLoginCandidates(normalized);
  const customerAliases = [
    { connectionUsers: { some: { username: normalized, isDeleted: false } } }
  ];
  if (phoneCandidates.length) {
    customerAliases.push({ lead: { phoneNumber: { in: phoneCandidates } } });
    customerAliases.push({ lead: { secondaryContactNumber: { in: phoneCandidates } } });
  }

  const customers = await prisma.customer.findMany({
    where: { isDeleted: false, OR: customerAliases },
    select: { id: true }
  });
  if (!customers.length) return null;

  // Refuse ambiguous aliases (for example, a phone shared by multiple customers).
  const portalUsers = await prisma.user.findMany({
    where: {
      customerId: { in: customers.map(customer => customer.id) },
      isDeleted: false
    },
    include: LOGIN_USER_INCLUDE,
    take: 2
  });
  return portalUsers.length === 1 ? portalUsers[0] : null;
}

// Email, portal username, Radius username, or customer phone login.
async function login(req, res) {
  const { email, password, rememberMe, totpCode } = req.body;
  if (!email || !password) return res.status(400).json({ error: 'Login identifier and password are required.' });

  const user = await findUserByLoginIdentifier(email);
  if (!user) return res.status(401).json({ error: 'Invalid credentials.' });

  const securityAllowed = await enforceLoginSecurityPolicies(req, res, user, email);
  if (!securityAllowed) return;

  const userStatus = String(user.status || '').toLowerCase();
  if (userStatus === 'inactive' || userStatus === 'disabled') {
    return res.status(403).json({ error: 'Your account is inactive or disabled. Please contact your administrator.' });
  }
  if (user.role && user.role.isActive === false) {
    return res.status(403).json({ error: 'Your role is currently deactivated. Please contact your administrator.' });
  }

  // Alias logins never use the ConnectionUser/Radius password.
  const valid = await bcrypt.compare(password, user.passwordHash);
  if (!valid) return res.status(401).json({ error: 'Invalid credentials.' });

  // Enforce TOTP 2FA if enabled for this user
  const ext2fa = await getExtendedProfileRow(user.id).catch(() => ({ twoFactorEnabled: false, twoFactorSecret: null }));
  if (ext2fa.twoFactorEnabled && ext2fa.twoFactorSecret) {
    if (!totpCode) {
      return res.json({ requires2fa: true, message: 'Two-factor authentication code required.' });
    }
    const { verifyTotpCode } = require('../utils/totp');
    if (!verifyTotpCode(ext2fa.twoFactorSecret, totpCode)) {
      return res.status(401).json({ error: 'Invalid 2FA verification code.' });
    }
  }

  return issueTokensAndSetCookies(req, res, user, rememberMe);
}

// Google OAuth login
async function googleLogin(req, res) {
  const { credential } = req.body;
  if (!credential) return res.status(400).json({ error: 'No Google credential provided.' });

  try {
    const ticket = await client.verifyIdToken({
      idToken: credential,
      audience: GOOGLE_CLIENT_ID,
    });
    const payload = ticket.getPayload();

    if (!payload || !payload.email) {
      return res.status(401).json({ error: 'Invalid Google token payload.' });
    }

    const email = payload.email;
    let user = await prisma.user.findUnique({
      where: { email },
      include: LOGIN_USER_INCLUDE
    });

    // SECURITY: Only allow existing users
    if (!user || user.isDeleted) {
      return res.status(403).json({ error: 'No account is associated with this Google email.' });
    }
    const userStatus = String(user.status || '').toLowerCase();
    if (userStatus === 'inactive' || userStatus === 'disabled') {
      return res.status(403).json({ error: 'Your account is inactive or disabled. Please contact your administrator.' });
    }
    if (user.role && user.role.isActive === false) {
      return res.status(403).json({ error: 'Your role is currently deactivated. Please contact your administrator.' });
    }

    const securityAllowed = await enforceLoginSecurityPolicies(req, res, user, email);
    if (!securityAllowed) return;

    // Optional: Update user's name if changed
    if (payload.name && user.name !== payload.name) {
      user = await prisma.user.update({
        where: { id: user.id },
        data: { name: payload.name },
        include: LOGIN_USER_INCLUDE
      });
    }

    // Default rememberMe to true for social logins
    return issueTokensAndSetCookies(req, res, user, true);

  } catch (error) {
    console.error('Google login verification error:', error);
    return res.status(401).json({ error: 'Invalid or expired Google credential.' });
  }
}

// Send a one-time reset link without revealing whether the account exists.
async function forgotPassword(req, res) {
  const { email } = req.body;
  if (!email) return res.status(400).json({ error: 'Email is required.' });

  try {
    const user = await prisma.user.findUnique({
      where: { email },
      include: { isp: true }
    });

    // Do not reveal whether an email exists in the system.
    const successResponse = { message: 'If the email is registered, a password reset link has been sent.' };

    if (!user || user.isDeleted || !user.ispId) {
      return res.json(successResponse);
    }

    const resetToken = crypto.randomBytes(32).toString('hex');
    const resetTokenHash = crypto.createHash('sha256').update(resetToken).digest('hex');
    const resetExpiresAt = new Date(Date.now() + 30 * 60 * 1000);

    await prisma.user.update({
      where: { id: user.id },
      data: { passwordResetTokenHash: resetTokenHash, passwordResetExpiresAt: resetExpiresAt }
    });

    const resetUrl = `${getRequestBaseUrl(req)}/reset-password?token=${encodeURIComponent(resetToken)}`;
    enqueueJob(`password reset email for user ${user.id}`, async () => {
      const rendered = await renderTemplate(user.ispId, 'EMAIL', 'password_reset', {
        userName: user.name || user.email,
        username: user.email,
        resetUrl,
        expiresIn: '30 minutes'
      }, {
        subject: `Reset your ${user.isp?.companyName || 'ISP'} password`,
        body: `Reset your password using this one-time link (valid for 30 minutes):\n${resetUrl}`
      }, prisma);
      await sendMail(user.ispId, {
        to: user.email,
        subject: rendered.subject,
        html: textToHtml(rendered.body)
      }, { ignoreNotificationSetting: true });
    });

    return res.json(successResponse);
  } catch (error) {
    console.error('Forgot password error:', error);
    return res.status(500).json({ error: 'Failed to process password reset request.' });
  }
}

async function resetPassword(req, res) {
  const { token, password } = req.body;
  if (!token || !password || String(password).length < 8) {
    return res.status(400).json({ error: 'A valid token and password of at least 8 characters are required.' });
  }

  try {
    const tokenHash = crypto.createHash('sha256').update(String(token)).digest('hex');
    const user = await prisma.user.findFirst({
      where: {
        passwordResetTokenHash: tokenHash,
        passwordResetExpiresAt: { gt: new Date() },
        isDeleted: false
      },
      select: { id: true }
    });
    if (!user) return res.status(400).json({ error: 'This reset link is invalid or has expired.' });

    await prisma.user.update({
      where: { id: user.id },
      data: {
        passwordHash: await bcrypt.hash(String(password), 10),
        passwordResetTokenHash: null,
        passwordResetExpiresAt: null
      }
    });
    return res.json({ message: 'Password reset successfully. You can now sign in.' });
  } catch (error) {
    console.error('Reset password error:', error);
    return res.status(500).json({ error: 'Failed to reset password.' });
  }
}

// Refresh access token
async function refresh(req, res) {
  const token = req.cookies['refresh_token'];
  if (!token) return res.status(401).json({ error: 'No refresh token provided.' });

  let payload;
  try { payload = jwt.verify(token, REFRESH_SECRET); }
  catch { return res.status(401).json({ error: 'Invalid refresh token.' }); }

  const user = await prisma.user.findUnique({ where: { id: payload.userId } });
  if (!user || user.isDeleted) return res.status(401).json({ error: 'User not found.' });

  const ipCheck = await checkIspIpWhitelist(prisma, user.ispId, req);
  if (!ipCheck.allowed) {
    console.warn(`[AUTH SECURITY] Blocked token refresh from non-whitelisted IP ${ipCheck.clientIp} for ${user.email}`);
    return res.status(403).json({ error: 'Your IP address is not authorized.' });
  }

  const newAccessToken = signAccessToken(user.id, user.ispId);

  res.cookie('access_token', newAccessToken, {
    httpOnly: true,
    secure: process.env.NODE_ENV === 'production',
    sameSite: 'Lax',
    path: '/',
    maxAge: 1000 * 60 * 15
  });

  res.json({ accessToken: newAccessToken });
}

// Get current authenticated user profile
async function me(req, res) {
  try {
    res.set('Cache-Control', 'no-store, no-cache, must-revalidate, private');
    const userId = req.user.id;
    const { ensureUiPermissionsOnce } = require('./roles.controller');
    await ensureUiPermissionsOnce(prisma);

    const user = await prisma.user.findUnique({
      where: { id: userId },
      include: {
        role: {
          include: {
            permissions: true
          }
        },
        userPermissions: {
          include: {
            permission: true
          }
        },
        userBranches: {
          include: {
            branch: true
          }
        },
        branch: true,
        isp: true,
        department: {
          select: { id: true, name: true }
        }
      }
    });

    if (!user || user.isDeleted) {
      return res.status(404).json({ error: 'User not found.' });
    }

    const safeUser = serializeAuthUser(user);
    if (safeUser.isPlatformSuperAdmin) {
      const allPerms = await prisma.permission.findMany({
        select: { id: true, name: true, menuName: true }
      }).catch(() => []);
      safeUser.effectivePermissions = allPerms;
      safeUser.deniedPermissionNames = [];
      safeUser.role = safeUser.role
        ? { ...safeUser.role, permissions: allPerms }
        : { id: 0, name: 'Super Admin', permissions: allPerms };
    }
    safeUser.platformDisabledPermissions = safeUser.isPlatformSuperAdmin
      ? []
      : (req.user?.platformDisabledPermissions || []);
    res.json({
      user: safeUser,
      impersonating: Boolean(req.cookies?.impersonator_token),
      defaultReadPermissions: Boolean(req.defaultReadPermissions),
      platformDisabledPermissions: safeUser.platformDisabledPermissions
    });
  } catch (error) {
    console.error('Error fetching user profile:', error);
    res.status(500).json({ error: 'Failed to fetch user profile.' });
  }
}

// Switch the user's active branch
async function switchBranch(req, res) {
  try {
    const userId = req.user.id;
    const { branchId } = req.body;

    if (!branchId) {
      return res.status(400).json({ error: 'Branch ID is required.' });
    }

    // Verify the user has access to this branch
    const roleName = typeof req.user.role === 'string' ? req.user.role : (req.user.role?.name || '');
    const isAdmin = Boolean(req.user?.isPlatformSuperAdmin) ||
                    roleName.toLowerCase() === 'admin' || 
                    roleName.toLowerCase() === 'administrator' || 
                    roleName.toLowerCase() === 'super admin' ||
                    roleName.toLowerCase() === 'isp_admin';
    
    const userWithBranches = await prisma.user.findUnique({
      where: { id: userId },
      include: { userBranches: true }
    });

    if (!isAdmin) {
      let hasAccess = userWithBranches.branchId === Number(branchId) ||
        userWithBranches.userBranches.some(ub => ub.branchId === Number(branchId));

      // If not directly assigned, check if it's a sub-branch of an assigned branch
      if (!hasAccess) {
        const assignedIds = new Set();
        if (userWithBranches.branchId) assignedIds.add(userWithBranches.branchId);
        userWithBranches.userBranches.forEach(ub => assignedIds.add(ub.branchId));
        
        const allBranches = await prisma.branch.findMany({ where: { ispId: userWithBranches.ispId, isDeleted: false } });
        const accessibleIds = new Set(assignedIds);
        
        let addedNew;
        do {
            addedNew = false;
            for (const branch of allBranches) {
                if (branch.parentId && accessibleIds.has(branch.parentId) && !accessibleIds.has(branch.id)) {
                    accessibleIds.add(branch.id);
                    addedNew = true;
                }
            }
        } while (addedNew);
        
        hasAccess = accessibleIds.has(Number(branchId));
      }

      if (!hasAccess) {
        return res.status(403).json({ error: 'You do not have access to this branch.' });
      }
    }

    const oldBranchId = userWithBranches?.branchId;

    // Update user's primary branch and preserve the old one
    const updated = await prisma.user.update({
      where: { id: userId },
      data: { 
        branchId: Number(branchId),
        ...(oldBranchId && oldBranchId !== Number(branchId) && {
          userBranches: {
            connectOrCreate: {
              where: { userId_branchId: { userId, branchId: oldBranchId } },
              create: { branchId: oldBranchId }
            }
          }
        })
      },
      include: {
        role: {
          include: { permissions: true }
        },
        userPermissions: {
          include: { permission: true }
        },
        userBranches: {
          include: { branch: true }
        },
        branch: true
      }
    });

    const safeUser = serializeAuthUser(updated);
    res.json({ message: 'Branch switched successfully', user: safeUser });
  } catch (error) {
    console.error('Error switching branch:', error);
    res.status(500).json({ error: 'Failed to switch branch.' });
  }
}

// Admin User Switch (Impersonate / Revert without login page)
async function switchUser(req, res) {
  try {
    const { targetUserId, revertToAdmin } = req.body || {};
    const commonOptions = {
      httpOnly: true,
      secure: process.env.NODE_ENV === 'production',
      sameSite: 'Lax',
      path: '/',
    };

    const impersonatorCookie = req.cookies?.impersonator_token;
    let impersonatorAdminId = null;
    if (impersonatorCookie) {
      try {
        const decoded = jwt.verify(impersonatorCookie, ACCESS_SECRET);
        impersonatorAdminId = decoded?.adminId || null;
      } catch {
        impersonatorAdminId = null;
      }
    }

    if (revertToAdmin) {
      if (!impersonatorAdminId) {
        return res.status(400).json({ error: 'No active admin impersonation session found' });
      }
      const adminUser = await prisma.user.findFirst({
        where: { id: Number(impersonatorAdminId), isDeleted: false },
        include: LOGIN_USER_INCLUDE
      });
      if (!adminUser) return res.status(404).json({ error: 'Original admin user not found' });
      res.clearCookie('impersonator_token', commonOptions);
      return issueTokensAndSetCookies(req, res, adminUser, true);
    }

    const roleName = String(typeof req.user?.role === 'string' ? req.user.role : req.user?.role?.name || '').toLowerCase();
    const isAdmin = Boolean(req.user?.isPlatformSuperAdmin) || ['admin', 'isp_admin', 'administrator', 'super_admin', 'global admin', 'global_admin'].includes(roleName);
    if (!isAdmin && !impersonatorAdminId) {
      return res.status(403).json({ error: 'Only administrators can switch users' });
    }

    if (!targetUserId) {
      return res.status(400).json({ error: 'targetUserId is required' });
    }

    const targetUser = await prisma.user.findFirst({
      where: {
        id: Number(targetUserId),
        ispId: req.ispId,
        isDeleted: false,
        ...(!req.user?.isPlatformSuperAdmin ? { isPlatformSuperAdmin: false } : {})
      },
      include: LOGIN_USER_INCLUDE
    });
    if (!targetUser) {
      return res.status(404).json({ error: 'Target user not found' });
    }

    const originalAdminId = impersonatorAdminId || req.user.id;
    const impersonatorToken = jwt.sign({ adminId: originalAdminId, ispId: req.ispId }, ACCESS_SECRET, { expiresIn: '12h' });
    res.cookie('impersonator_token', impersonatorToken, {
      ...commonOptions,
      maxAge: 1000 * 60 * 60 * 12
    });

    return issueTokensAndSetCookies(req, res, targetUser, true);
  } catch (error) {
    console.error('Error switching user:', error);
    return res.status(500).json({ error: 'Failed to switch user.' });
  }
}

// Logout user
function logout(req, res) {
  const clearOptions = {
    path: '/',
    httpOnly: true,
    secure: process.env.NODE_ENV === 'production',
    sameSite: 'Lax'
  };

  res.clearCookie('access_token', clearOptions);
  res.clearCookie('refresh_token', clearOptions);
  res.clearCookie('impersonator_token', clearOptions);

  res.json({ message: 'Logged out successfully' });
}

let profileTableEnsured = false;
async function ensureUserProfileTable() {
  if (profileTableEnsured) return;
  await prisma.$executeRawUnsafe(`
    CREATE TABLE IF NOT EXISTS user_profile_extended (
      user_id INTEGER PRIMARY KEY,
      details JSONB NOT NULL DEFAULT '{}'::jsonb,
      documents JSONB NOT NULL DEFAULT '[]'::jsonb,
      two_factor_enabled BOOLEAN NOT NULL DEFAULT FALSE,
      two_factor_secret TEXT,
      updated_at TIMESTAMP NOT NULL DEFAULT NOW()
    )
  `);
  await prisma.$executeRawUnsafe(`ALTER TABLE user_profile_extended ADD COLUMN IF NOT EXISTS two_factor_enabled BOOLEAN NOT NULL DEFAULT FALSE`);
  await prisma.$executeRawUnsafe(`ALTER TABLE user_profile_extended ADD COLUMN IF NOT EXISTS two_factor_secret TEXT`);
  profileTableEnsured = true;
}

async function getExtendedProfileRow(userId) {
  await ensureUserProfileTable();
  const rows = await prisma.$queryRawUnsafe(
    `SELECT user_id, details, documents, two_factor_enabled, two_factor_secret, updated_at FROM user_profile_extended WHERE user_id = $1`,
    Number(userId)
  );
  const row = rows?.[0];
  return {
    details: row?.details && typeof row.details === 'object' ? row.details : {},
    documents: Array.isArray(row?.documents) ? row.documents : [],
    twoFactorEnabled: Boolean(row?.two_factor_enabled),
    twoFactorSecret: row?.two_factor_secret || null
  };
}

async function getTwoFactorStatus(req, res) {
  try {
    const userId = Number(req.user?.id);
    if (!userId) return res.status(401).json({ error: 'Unauthorized' });
    const ext = await getExtendedProfileRow(userId);
    return res.json({ success: true, enabled: Boolean(ext.twoFactorEnabled) });
  } catch (error) {
    return res.status(500).json({ error: 'Failed to load 2FA status' });
  }
}

async function setupTwoFactor(req, res) {
  try {
    const userId = Number(req.user?.id);
    if (!userId) return res.status(401).json({ error: 'Unauthorized' });
    const { generateBase32Secret, buildOtpAuthUri } = require('../utils/totp');
    const secret = generateBase32Secret(20);
    const otpauthUrl = buildOtpAuthUri({ secret, email: req.user?.email || `user-${userId}@kashtrix` });
    await ensureUserProfileTable();
    await prisma.$executeRawUnsafe(
      `INSERT INTO user_profile_extended (user_id, two_factor_secret, two_factor_enabled, updated_at)
       VALUES ($1, $2, FALSE, NOW())
       ON CONFLICT (user_id) DO UPDATE SET two_factor_secret = $2, updated_at = NOW()`,
      userId,
      secret
    );
    return res.json({ success: true, secret, otpauthUrl });
  } catch (error) {
    return res.status(500).json({ error: 'Failed to initialize 2FA setup' });
  }
}

async function enableTwoFactor(req, res) {
  try {
    const userId = Number(req.user?.id);
    if (!userId) return res.status(401).json({ error: 'Unauthorized' });
    const code = String(req.body?.code || '').trim();
    const ext = await getExtendedProfileRow(userId);
    if (!ext.twoFactorSecret) return res.status(400).json({ error: 'Run 2FA setup first' });
    const { verifyTotpCode } = require('../utils/totp');
    if (!verifyTotpCode(ext.twoFactorSecret, code)) {
      return res.status(400).json({ error: 'Invalid 6-digit authenticator code' });
    }
    await prisma.$executeRawUnsafe(
      `UPDATE user_profile_extended SET two_factor_enabled = TRUE, updated_at = NOW() WHERE user_id = $1`,
      userId
    );
    return res.json({ success: true, enabled: true, message: 'Two-factor authentication enabled' });
  } catch (error) {
    return res.status(500).json({ error: 'Failed to enable 2FA' });
  }
}

async function disableTwoFactor(req, res) {
  try {
    const userId = Number(req.user?.id);
    if (!userId) return res.status(401).json({ error: 'Unauthorized' });
    const { password, code } = req.body || {};
    const ext = await getExtendedProfileRow(userId);
    const { verifyTotpCode } = require('../utils/totp');
    if (code && ext.twoFactorSecret && verifyTotpCode(ext.twoFactorSecret, code)) {
      // verified by TOTP
    } else if (password) {
      const user = await prisma.user.findUnique({ where: { id: userId }, select: { passwordHash: true } });
      const ok = user && (await bcrypt.compare(String(password), user.passwordHash));
      if (!ok) return res.status(400).json({ error: 'Invalid password' });
    } else {
      return res.status(400).json({ error: 'Provide current password or 6-digit 2FA code to disable 2FA' });
    }
    await prisma.$executeRawUnsafe(
      `UPDATE user_profile_extended SET two_factor_enabled = FALSE, two_factor_secret = NULL, updated_at = NOW() WHERE user_id = $1`,
      userId
    );
    return res.json({ success: true, enabled: false, message: 'Two-factor authentication disabled' });
  } catch (error) {
    return res.status(500).json({ error: 'Failed to disable 2FA' });
  }
}

async function getMyProfileDetails(req, res) {
  try {
    const userId = Number(req.user?.id);
    if (!userId) return res.status(401).json({ error: 'Unauthorized' });
    const ext = await getExtendedProfileRow(userId);
    return res.json({ success: true, ...ext });
  } catch (error) {
    console.error('Error getting extended profile:', error);
    return res.status(500).json({ error: 'Failed to load profile details' });
  }
}

async function uploadProfileDocument(req, res) {
  try {
    const userId = Number(req.user?.id);
    if (!userId) return res.status(401).json({ error: 'Unauthorized' });
    if (!req.file) return res.status(400).json({ error: 'File is required' });

    const ext = await getExtendedProfileRow(userId);
    const newDoc = {
      id: `doc_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
      label: String(req.body?.label || req.file.originalname || 'Document').trim(),
      category: String(req.body?.category || 'General').trim(),
      fileName: req.file.originalname,
      mimeType: req.file.mimetype,
      size: req.file.size,
      url: `/uploads/${req.file.filename}`,
      uploadedAt: new Date().toISOString()
    };
    const nextDocs = [newDoc, ...ext.documents];
    await prisma.$executeRawUnsafe(
      `INSERT INTO user_profile_extended (user_id, details, documents, updated_at)
       VALUES ($1, '{}'::jsonb, $2::jsonb, NOW())
       ON CONFLICT (user_id) DO UPDATE SET documents = $2::jsonb, updated_at = NOW()`,
      userId,
      JSON.stringify(nextDocs)
    );
    return res.json({ success: true, document: newDoc, documents: nextDocs });
  } catch (error) {
    console.error('Error uploading profile document:', error);
    return res.status(500).json({ error: 'Failed to upload document' });
  }
}

async function deleteProfileDocument(req, res) {
  try {
    const userId = Number(req.user?.id);
    if (!userId) return res.status(401).json({ error: 'Unauthorized' });
    const docId = String(req.params.docId || '').trim();
    const ext = await getExtendedProfileRow(userId);
    const nextDocs = ext.documents.filter((d) => String(d.id) !== docId);
    await prisma.$executeRawUnsafe(
      `INSERT INTO user_profile_extended (user_id, details, documents, updated_at)
       VALUES ($1, '{}'::jsonb, $2::jsonb, NOW())
       ON CONFLICT (user_id) DO UPDATE SET documents = $2::jsonb, updated_at = NOW()`,
      userId,
      JSON.stringify(nextDocs)
    );
    return res.json({ success: true, documents: nextDocs });
  } catch (error) {
    console.error('Error deleting profile document:', error);
    return res.status(500).json({ error: 'Failed to delete document' });
  }
}

// Update current user's profile (name, email, profilePicture + extended details)
async function updateMyProfile(req, res) {
  try {
    const userId = Number(req.user?.id);
    if (!userId) return res.status(401).json({ error: 'Unauthorized' });

    const { name, email, details } = req.body || {};
    const updateData = {};
    if (name !== undefined && String(name).trim()) {
      updateData.name = String(name).trim();
    }
    if (email !== undefined && String(email).trim()) {
      const normalizedEmail = String(email).trim().toLowerCase();
      const existing = await prisma.user.findFirst({
        where: { email: normalizedEmail, id: { not: userId } }
      });
      if (existing) {
        return res.status(409).json({ error: 'Email is already in use by another account' });
      }
      updateData.email = normalizedEmail;
    }
    const profilePicFile = req.file || req.files?.profilePicture?.[0];
    if (profilePicFile) {
      updateData.profilePicture = `/uploads/${profilePicFile.filename}`;
    }

    const updated = await prisma.user.update({
      where: { id: userId },
      data: updateData,
      include: LOGIN_USER_INCLUDE
    });

    const ext = await getExtendedProfileRow(userId);
    let parsedDetails = ext.details;
    if (details !== undefined) {
      const incoming = typeof details === 'string' ? JSON.parse(details || '{}') : details;
      if (incoming && typeof incoming === 'object') {
        parsedDetails = { ...ext.details, ...incoming };
      }
    }
    if (req.files?.coverImage?.[0]) {
      parsedDetails.coverImage = `/uploads/${req.files.coverImage[0].filename}`;
    }
    if (req.files?.signatureImage?.[0]) {
      parsedDetails.signatureImage = `/uploads/${req.files.signatureImage[0].filename}`;
    }
    await prisma.$executeRawUnsafe(
      `INSERT INTO user_profile_extended (user_id, details, documents, updated_at)
       VALUES ($1, $2::jsonb, '[]'::jsonb, NOW())
       ON CONFLICT (user_id) DO UPDATE SET details = $2::jsonb, updated_at = NOW()`,
      userId,
      JSON.stringify(parsedDetails)
    );

    const safeUser = serializeAuthUser(updated);
    return res.json({ success: true, user: safeUser, details: parsedDetails, documents: ext.documents, message: 'Profile updated successfully' });
  } catch (error) {
    console.error('Error updating profile:', error);
    return res.status(500).json({ error: 'Failed to update profile' });
  }
}

// Change current user's password
async function changeMyPassword(req, res) {
  try {
    const userId = Number(req.user?.id);
    if (!userId) return res.status(401).json({ error: 'Unauthorized' });

    const { currentPassword, newPassword } = req.body || {};
    if (!currentPassword || !newPassword) {
      return res.status(400).json({ error: 'Current password and new password are required' });
    }
    if (String(newPassword).length < 6) {
      return res.status(400).json({ error: 'New password must be at least 6 characters' });
    }

    const user = await prisma.user.findUnique({ where: { id: userId } });
    if (!user) return res.status(404).json({ error: 'User not found' });

    const isValid = await bcrypt.compare(String(currentPassword), user.passwordHash);
    if (!isValid) {
      return res.status(400).json({ error: 'Current password is incorrect' });
    }

    const hashed = await bcrypt.hash(String(newPassword), 10);
    await prisma.user.update({
      where: { id: userId },
      data: { passwordHash: hashed }
    });

    return res.json({ success: true, message: 'Password updated successfully' });
  } catch (error) {
    console.error('Error changing password:', error);
    return res.status(500).json({ error: 'Failed to change password' });
  }
}

module.exports = {
  login,
  googleLogin,
  forgotPassword,
  resetPassword,
  refresh,
  logout,
  me,
  switchBranch,
  switchUser,
  updateMyProfile,
  getMyProfileDetails,
  uploadProfileDocument,
  deleteProfileDocument,
  getTwoFactorStatus,
  setupTwoFactor,
  enableTwoFactor,
  disableTwoFactor,
  changeMyPassword,
};
