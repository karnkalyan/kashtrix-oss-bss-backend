// src/routes/authRoutes.js
const express           = require('express');
const multer            = require('multer');
const path              = require('path');
const { login, refresh, logout, googleLogin, forgotPassword, resetPassword, me, switchBranch, switchUser, updateMyProfile, getMyProfileDetails, uploadProfileDocument, deleteProfileDocument, getTwoFactorStatus, setupTwoFactor, enableTwoFactor, disableTwoFactor, changeMyPassword } = require('../controllers/auth.controller');
const createRateLimit = require('../middlewares/rateLimit');

const loginIpLimiter = createRateLimit({
  windowMs: 60 * 1000,
  max: 10,
  keyGenerator: (req) => `login_ip:${createRateLimit.getClientIp(req)}`,
  message: 'Too many login attempts from this IP. Please wait 1 minute and try again.'
});

const resetIpLimiter = createRateLimit({
  windowMs: 60 * 1000,
  max: 5,
  keyGenerator: (req) => `reset_ip:${createRateLimit.getClientIp(req)}`,
  message: 'Too many password reset requests. Please wait 1 minute and try again.'
});

const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, path.resolve(__dirname, '../../uploads')),
  filename: (req, file, cb) => cb(null, `${Date.now()}-${file.originalname.replace(/[^a-zA-Z0-9.]/g, '_')}`)
});
const upload = multer({ storage, limits: { fileSize: 5 * 1024 * 1024 } });

module.exports = (prisma) => {
  const router = express.Router();
  const isAuthenticated = require('../middlewares/isAuthenticated')(prisma);

  // Public routes (no auth required)
  router.post('/login',   loginIpLimiter, login);
  router.post('/refresh', refresh);
  router.post('/logout',  logout);
  router.post('/google', loginIpLimiter, googleLogin);
  router.post('/forgot-password', resetIpLimiter, forgotPassword);
  router.post('/reset-password', resetIpLimiter, resetPassword);

  // Protected routes (auth required)
  router.get('/me', isAuthenticated, me);
  router.get('/profile/details', isAuthenticated, getMyProfileDetails);
  router.put('/profile', isAuthenticated, upload.fields([
    { name: 'profilePicture', maxCount: 1 },
    { name: 'coverImage', maxCount: 1 },
    { name: 'signatureImage', maxCount: 1 },
  ]), updateMyProfile);
  router.post('/profile/documents', isAuthenticated, upload.single('file'), uploadProfileDocument);
  router.delete('/profile/documents/:docId', isAuthenticated, deleteProfileDocument);
  router.get('/2fa/status', isAuthenticated, getTwoFactorStatus);
  router.post('/2fa/setup', isAuthenticated, setupTwoFactor);
  router.post('/2fa/enable', isAuthenticated, enableTwoFactor);
  router.post('/2fa/disable', isAuthenticated, disableTwoFactor);
  router.post('/change-password', isAuthenticated, changeMyPassword);
  router.post('/switch-branch', isAuthenticated, switchBranch);
  router.post('/switch-user', isAuthenticated, switchUser);

  return router;
};
