const express = require('express');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const isAuthenticated = require('../middlewares/isAuthenticated');
const checkAnyPermission = require('../middlewares/checkAnyPermission');
const controller = require('../controllers/softwareSupport.controller');

const uploadDir = path.resolve(__dirname, '../../uploads/software-support');
if (!fs.existsSync(uploadDir)) {
  fs.mkdirSync(uploadDir, { recursive: true });
}

const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, uploadDir),
  filename: (req, file, cb) => {
    const ext = path.extname(file.originalname || '').toLowerCase() || '.webp';
    const safeExt = ['.webp', '.png', '.jpg', '.jpeg', '.gif'].includes(ext) ? ext : '.webp';
    cb(null, `ssf-${Date.now()}-${Math.round(Math.random() * 1e6)}${safeExt}`);
  }
});

const upload = multer({
  storage,
  limits: { fileSize: 15 * 1024 * 1024, files: 10 },
  fileFilter: (req, file, cb) => {
    if (String(file.mimetype || '').startsWith('image/')) {
      cb(null, true);
    } else {
      cb(new Error('Only image files are allowed for screenshots.'), false);
    }
  }
});

module.exports = (prisma) => {
  const router = express.Router();
  const auth = isAuthenticated(prisma);
  const canView = checkAnyPermission([
    'nav_support_software_forum',
    'support_software_forum_view',
    'support_software_forum_create',
    'support_software_forum_reply',
    'support_software_forum_status'
  ]);
  const canCreateOrReply = checkAnyPermission([
    'nav_support_software_forum',
    'support_software_forum_create',
    'support_software_forum_reply'
  ]);
  const canUpdateStatus = checkAnyPermission([
    'nav_support_software_forum',
    'support_software_forum_status'
  ]);

  router.get('/email-config', auth, controller.getEmailConfig);
  router.put('/email-config', auth, controller.updateEmailConfig);
  router.post('/email-config/test', auth, controller.sendTestEmail);

  router.get('/', auth, canView, controller.listIssues);
  router.get('/:id', auth, canView, controller.getIssueById);
  router.post('/', auth, canCreateOrReply, upload.array('screenshots', 10), controller.createIssue);
  router.post('/:id/comments', auth, canCreateOrReply, upload.array('screenshots', 5), controller.addComment);
  router.patch('/:id/status', auth, canUpdateStatus, controller.updateStatus);
  router.delete('/:id', auth, controller.deleteIssue);

  return router;
};
