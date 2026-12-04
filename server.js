#!/usr/bin/env node
'use strict';
process.env.NODE_ENV = process.env.NODE_ENV || 'production';
require('dotenv').config();
const { startServer } = require('./dist/server/index.js');
startServer();
