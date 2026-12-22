'use strict';

const fs = require('node:fs');
const express = require('express');

function createHealthRouter({ db, config }) {
  const router = express.Router();

  router.get('/health', (req, res) => {
    try {
      const row = db.prepare('SELECT 1 AS ok').get();
      if (!row || row.ok !== 1) {
        return res.status(503).json({ ok: false, error: 'database_check_failed' });
      }
      fs.accessSync(config.filesDir, fs.constants.R_OK | fs.constants.W_OK);
      return res.status(200).json({ ok: true });
    } catch {
      return res.status(503).json({ ok: false, error: 'health_check_failed' });
    }
  });

  return router;
}

module.exports = { createHealthRouter };
