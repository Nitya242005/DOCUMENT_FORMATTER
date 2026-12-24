import { Router } from 'express';
import { validateWebsiteUrl } from '../utils/urlValidation.js';

const router = Router();

/**
 * POST /api/url/validate { url }: is the address well formed? (No network access.)
 * Searching a website and downloading its PDFs: routes/website.js (Phase 8).
 */
router.post('/validate', (req, res) => {
  const result = validateWebsiteUrl(req.body?.url);
  res.status(result.valid ? 200 : 422).json({
    ...result,
    available: true,
  });
});

export default router;
