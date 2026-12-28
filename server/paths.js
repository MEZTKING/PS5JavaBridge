const path = require('path');

const APP_ROOT = path.join(__dirname, '..');
const DATA_ROOT = process.env.PS5JB_DATA_DIR || APP_ROOT;
const IS_PACKAGED = process.env.PS5JB_PACKAGED === '1';

module.exports = {
  APP_ROOT,
  DATA_ROOT,
  IS_PACKAGED,
  DATA_DIR: path.join(DATA_ROOT, 'data'),
  RUNTIME_DIR: path.join(DATA_ROOT, 'runtime'),
  GEYSER_DIR: path.join(DATA_ROOT, 'runtime', 'geyser'),
  PORTABLE_JAVA_DIR: path.join(DATA_ROOT, 'runtime', 'java'),
};
