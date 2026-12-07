'use strict';
// Экспорт демо-набора в JSON (для импорта через GUI или тестов интеграций).
//   node scripts/export-demo.js [путь]   (по умолчанию ./demo-dataset.json, в git не коммитится)
const fs = require('fs');
const path = require('path');
const { generateDemo } = require('../src/core/demo');

const out = process.argv[2] || path.join(process.cwd(), 'demo-dataset.json');
const d = generateDemo();
fs.writeFileSync(out, JSON.stringify({ employees: d.employees, counterparties: d.counterparties, deals: d.deals, events: d.events }, null, 1));
console.log(`Сохранено: ${out} (${d.events.length} событий)`);
