function normalizeVersion(value) {
  return String(value || '').trim().replace(/^v/i, '').toLowerCase();
}

function mergeReleaseHistory(releases = [], tags = []) {
  const byVersion = new Map();

  for (const release of Array.isArray(releases) ? releases : []) {
    const version = String(release?.version || release?.tag_name || '').trim();
    const key = normalizeVersion(version);
    if (key) byVersion.set(key, { ...release, version });
  }

  for (const tag of Array.isArray(tags) ? tags : []) {
    const version = String(tag?.name || tag?.version || '').trim();
    const key = normalizeVersion(version);
    if (!key || byVersion.has(key)) continue;
    byVersion.set(key, {
      version,
      name: `الإصدار ${version}`,
      publishedAt: null,
      prerelease: false,
      url: `https://github.com/logo123presentation-blip/royal-dam-erb/releases/tag/${encodeURIComponent(version)}`,
      notes: 'إصدار موسوم في مستودع المصدر.'
    });
  }

  return [...byVersion.values()];
}

module.exports = { normalizeVersion, mergeReleaseHistory };
