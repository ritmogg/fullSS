// Build a download filename (without extension) from a template.
// Tokens: {domain} {title} {date} (YYYY-MM-DD) {time} (HH-mm-ss) {mode}
export function buildFilename(template, { url = '', title = '', mode = '', date = new Date() } = {}) {
  let domain = '';
  try { domain = new URL(url).hostname.replace(/^www\./, ''); } catch { /* ignore */ }
  const pad = n => String(n).padStart(2, '0');
  const map = {
    domain: domain || 'page',
    title: title || 'untitled',
    date: `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`,
    time: `${pad(date.getHours())}-${pad(date.getMinutes())}-${pad(date.getSeconds())}`,
    mode
  };
  const name = (template || 'screenshot-{date}-{time}').replace(/\{(\w+)\}/g, (m, k) => (k in map ? map[k] : m));
  // strip characters illegal in filenames, collapse whitespace, limit length
  return name.replace(/[\\/:*?"<>|\u0000-\u001f]+/g, '_').replace(/\s+/g, ' ').trim().slice(0, 180) || 'screenshot';
}
