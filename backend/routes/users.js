const express = require('express');
const router = express.Router();
const multer = require('multer');
const { requireAuth, requireRole } = require('../middleware/auth');
const {
  generateId,
  generateEmail,
  createUser,
  getUser,
  listUsers,
  exportUsers,
  updateUser,
  deleteUser,
  getOverview,
  generateScannerKey,
  listParentLinks,
  linkParentToStudent,
  unlinkParentFromStudent,
  listStudents,
  bulkAssignSection,
  promoteStudents,
  graduateStudents,
  undoGraduateStudents,
  getPromotionReport,
  exportPromotionReport,
  downloadImportTemplate,
  bulkImportStudents,
  resetDefaultPassword,
  bulkResetPassword,
  bulkUpdateStatus,
  bulkArchiveUsers,
  bulkDeleteUsers,
} = require('../controllers/userManagementController');

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 10 * 1024 * 1024 } });

router.use(requireAuth, requireRole('admin'));

router.get('/overview', getOverview);
router.get('/generate-id', generateId);
router.get('/generate-email', generateEmail);
router.post('/generate-scanner-key', generateScannerKey);
router.get('/export', exportUsers);
router.get('/export.xlsx', exportUsers);
router.get('/export.csv', exportUsers);
router.get('/promotion-report/export', exportPromotionReport);
router.get('/promotion-report', getPromotionReport);
router.get('/bulk-import/template', downloadImportTemplate);
router.post('/bulk-import', upload.single('importFile'), bulkImportStudents);
router.get('/parent-links', listParentLinks);
router.post('/parent-links', linkParentToStudent);
router.delete('/parent-links/:id', unlinkParentFromStudent);
router.get('/students', listStudents);
router.post('/bulk-assign-section', bulkAssignSection);
router.post('/bulk-reset-password', bulkResetPassword);
router.post('/bulk-status', bulkUpdateStatus);
router.post('/bulk-archive', bulkArchiveUsers);
router.post('/bulk-delete', bulkDeleteUsers);
router.post('/promote', promoteStudents);
router.post('/graduate', graduateStudents);
router.post('/undo-graduate', undoGraduateStudents);
router.get('/', listUsers);
router.post('/', createUser);
router.get('/:id', getUser);
router.patch('/:id', updateUser);
router.post('/:id/reset-default-password', resetDefaultPassword);
router.delete('/:id', deleteUser);

module.exports = router;
