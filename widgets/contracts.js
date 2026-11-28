'use strict';

// «Исполнение договоров» (репозиторий budget-widget, файл ContractsWidget.html).
const fs = require('fs');
const path = require('path');

const FILE = path.join(__dirname, '..', 'sources', 'budget-widget', 'ContractsWidget.html');

module.exports = function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Content-Type', 'text/html; charset=utf-8');

  if (req.method === 'DELETE' || req.method === 'PUT' || req.method === 'PATCH') {
    res.statusCode = 405;
    return res.end('Method Not Allowed');
  }

  try {
    const html = fs.readFileSync(FILE, 'utf8');
    res.statusCode = 200;
    return res.end(html);
  } catch (err) {
    res.statusCode = 500;
    return res.end('Error loading widget: ' + err.message);
  }
};
