#!/usr/bin/env node
'use strict';

require('dotenv').config({ quiet: true });
const path = require('node:path');
const { openDatabase } = require('../db/database');

const dataDir = path.resolve(process.cwd(), process.env.DATA_DIR || './data');
const dbPath = path.resolve(process.cwd(), process.env.DB_PATH || path.join(dataDir, 'app.sqlite'));

const db = openDatabase(dbPath);
db.close();
console.log(`Initialized ProSign SQLite database at ${dbPath}`);
