'use strict';

const DEFAULT_META = Object.freeze({
  APP_NAME: 'AGAVA',
  RUNTIME_VERSION: '2.1.3',
  REPOSITORY_URL: 'https://github.com/xroneyaa/AGAVA.git',
  DOCS_URL: 'https://github.com/xroneyaa/AGAVA#readme',
  SUPPORT_URL: 'https://antigravity.google/support',
});

function isAgavaPackage(candidate) {
  if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) return false;
  return candidate.name === 'agava' || candidate.build?.productName === 'AGAVA';
}

function loadMeta() {
  try {
    const packageJson = require('../../package.json');
    if (
      isAgavaPackage(packageJson) &&
      typeof packageJson.version === 'string' &&
      /^\d+\.\d+\.\d+$/.test(packageJson.version)
    ) {
      return Object.freeze({
        APP_NAME: packageJson.build?.productName || DEFAULT_META.APP_NAME,
        RUNTIME_VERSION: packageJson.version,
        REPOSITORY_URL: packageJson.repository?.url || DEFAULT_META.REPOSITORY_URL,
        DOCS_URL: packageJson.homepage || DEFAULT_META.DOCS_URL,
        SUPPORT_URL: DEFAULT_META.SUPPORT_URL,
      });
    }
  } catch {
    // Injected runtime inside Antigravity app.asar has no AGAVA package.json.
  }
  return DEFAULT_META;
}

module.exports = loadMeta();
