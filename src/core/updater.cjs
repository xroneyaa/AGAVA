'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const https = require('node:https');

const RELEASE_API = 'https://api.github.com/repos/xroneyaa/AGAVA/releases/latest';
const RELEASES_URL = 'https://github.com/xroneyaa/AGAVA/releases';
const MAX_RESPONSE_BYTES = 512 * 1024;

function normalizeVersion(value) {
  const match = /^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?(?:[-+].*)?$/i.exec(String(value || '').trim());
  if (!match) return null;
  return { major: Number(match[1]), minor: Number(match[2] || 0), patch: Number(match[3] || 0), label: String(value).trim() };
}
function compareVersions(left, right) {
  const a = normalizeVersion(left);
  const b = normalizeVersion(right);
  if (!a || !b) return 0;
  for (const key of ['major', 'minor', 'patch']) {
    if (a[key] !== b[key]) return a[key] > b[key] ? 1 : -1;
  }
  return 0;
}
function selectAsset(assets, platform = process.platform) {
  if (!Array.isArray(assets)) return null;
  const suffix = platform === 'win32' ? /windows.*x64\.exe$/i : null;
  if (suffix) {
    const match = assets.find(asset => asset && typeof asset.name === 'string' && suffix.test(asset.name) && typeof asset.browser_download_url === 'string');
    if (match) return { name: match.name, url: match.browser_download_url, size: Number(match.size) || 0 };
  }
  return null;
}
function parseRelease(payload, currentVersion) {
  const tag = payload && typeof payload.tag_name === 'string' ? payload.tag_name.trim() : '';
  const version = tag.replace(/^v/i, '');
  const htmlUrl = payload && typeof payload.html_url === 'string' && /^https:\/\/github\.com\/xroneyaa\/AGAVA\//i.test(payload.html_url)
    ? payload.html_url : RELEASES_URL;
  const asset = selectAsset(payload && payload.assets);
  const prerelease = payload && payload.prerelease === true;
  const updateAvailable = Boolean(version) && compareVersions(version, currentVersion) > 0;
  return {
    currentVersion: String(currentVersion || ''),
    latestVersion: version || null,
    tag: tag || null,
    updateAvailable,
    prerelease,
    publishedAt: payload && typeof payload.published_at === 'string' ? payload.published_at : null,
    name: payload && typeof payload.name === 'string' ? payload.name.slice(0, 160) : null,
    notes: payload && typeof payload.body === 'string' ? payload.body.slice(0, 6000) : '',
    releaseUrl: htmlUrl,
    downloadUrl: asset ? asset.url : null,
    assetName: asset ? asset.name : null,
    assetSize: asset ? asset.size : 0,
  };
}
function requestJson(url, { requestImpl, timeoutMs = 8000 } = {}) {
  return new Promise((resolve, reject) => {
    const impl = typeof requestImpl === 'function' ? requestImpl : https.get;
    let settled = false;
    const finish = (error, value) => { if (settled) return; settled = true; if (error) reject(error); else resolve(value); };
    let req;
    try {
      req = impl(url, {
        headers: {
          'user-agent': 'AGAVA-updater',
          accept: 'application/vnd.github+json',
          'x-github-api-version': '2022-11-28',
        },
        timeout: timeoutMs,
      }, res => {
        const status = res.statusCode || 0;
        if (status !== 200) {
          res.resume?.();
          finish(Object.assign(new Error(`GitHub release check failed with HTTP ${status}.`), { statusCode: status }));
          return;
        }
        const chunks = [];
        let length = 0;
        res.on('data', chunk => {
          length += chunk.length;
          if (length > MAX_RESPONSE_BYTES) { res.destroy?.(); finish(new Error('Update manifest is too large.')); return; }
          chunks.push(chunk);
        });
        res.on('error', error => finish(error));
        res.on('end', () => {
          try { finish(null, JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
          catch { finish(new Error('Update manifest is not valid JSON.')); }
        });
      });
    } catch (error) { finish(error); return; }
    if (req && typeof req.on === 'function') {
      req.on('error', error => finish(error));
      req.on('timeout', () => { try { req.destroy(new Error('Update request timed out.')); } catch { /* ignore */ } finish(new Error('Update request timed out.')); });
    }
    if (req && typeof req.setTimeout === 'function') req.setTimeout(timeoutMs, () => { try { req.destroy(new Error('Update request timed out.')); } catch { /* ignore */ } finish(new Error('Update request timed out.')); });
  });
}
async function checkForUpdate(currentVersion, { requestImpl, releaseUrl = RELEASE_API, timeoutMs } = {}) {
  try {
    const payload = await requestJson(releaseUrl, { requestImpl, timeoutMs });
    const result = parseRelease(payload, currentVersion);
    return { ok: true, checkedAt: new Date().toISOString(), releasesUrl: RELEASES_URL, ...result };
  } catch (error) {
    return {
      ok: false, checkedAt: new Date().toISOString(), currentVersion: String(currentVersion || ''), latestVersion: null,
      updateAvailable: false, releasesUrl: RELEASES_URL, error: error?.message || 'Update check failed.',
    };
  }
}

module.exports = { RELEASE_API, RELEASES_URL, normalizeVersion, compareVersions, selectAsset, parseRelease, checkForUpdate, requestJson };
