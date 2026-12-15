import { sanitizeArticleHtml } from './sanitize';

export const SITE_NAME = 'takatabi';
export const SITE_DESCRIPTION = 'Travel guides, lounge reviews, and trip ideas from takatabi.';
export const SITE_URL = 'https://takatabi.net';

export const CATEGORIES = [
  { key: 'domestic', label: '国内旅行', cmsNames: ['domestic', '国内旅行', 'Domestic Travel'] },
  { key: 'overseas', label: '海外旅行', cmsNames: ['overseas', '海外旅行', 'Overseas Travel'] },
  { key: 'lounge', label: 'ラウンジ', cmsNames: ['lounge', 'ラウンジ', 'Airport Lounges'] },
  { key: 'train', label: '鉄道', cmsNames: ['train', '鉄道', 'Train Travel'] }
];

export function absoluteUrl(path = '/') {
  return new URL(path, SITE_URL).toString();
}

export function stripHtml(html = '') {
  return html.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
}

export function imageUrl(image?: string | { url?: string }) {
  if (!image) return '/contents/photo/kyoto2.jpg';
  if (typeof image === 'string') {
    if (image.startsWith('public/')) return image.replace(/^public/, '');
    return image;
  }
  return image.url || '/contents/photo/kyoto2.jpg';
}

export function formatDate(iso?: string) {
  if (!iso) return '';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  return new Intl.DateTimeFormat('ja-JP', {
    year: 'numeric',
    month: 'long',
    day: 'numeric'
  }).format(date);
}

export function tagLabels(article: {
  tag?: string | { name?: string; id?: string } | Array<string | { name?: string; id?: string }>;
  tags?: Array<string | { name?: string; id?: string }>;
}) {
  const raw = article.tags || article.tag || [];
  const values = Array.isArray(raw) ? raw : [raw];
  return values
    .map(tag => {
      if (!tag) return '';
      if (typeof tag === 'object') return tag.name || tag.id || '';
      return String(tag);
    })
    .filter(Boolean);
}

export function articleHtml(content = '') {
  return content
    .replace(/!\[[^\]]*\]\((?:public)?(\/contents\/[^)]+)\)/g, '<img src="$1" class="cms-image" alt="" />')
    .replace(/<img([^>]*?)src=["']public(\/contents\/[^"']+)["']([^>]*)>/g, '<img$1src="$2"$3>')
    .replace(/<img(?![^>]*class=)([^>]*)>/g, '<img$1 class="cms-image">');
}

export function withToc(content = '') {
  const toc: Array<{ tag: string; id: string; text: string }> = [];
  let index = 0;
  const html = articleHtml(content).replace(/<(h[23])([^>]*)>(.*?)<\/\1>/g, (_match, tag, attrs, text) => {
    const id = `heading-${index++}`;
    const cleanText = stripHtml(text);
    toc.push({ tag, id, text: cleanText });
    return `<${tag} id="${id}"${attrs}>${text}</${tag}>`;
  });
  return { toc, html: sanitizeArticleHtml(html) };
}

export type LinkCardImage = { src: string; kind: 'og' | 'icon' };

const linkCardMetadataCache = new Map<string, Promise<LinkCardImage | null>>();
const LINK_CARD_FETCH_TIMEOUT_MS = 4000;
const GOOGLE_MAPS_FETCH_TIMEOUT_MS = 12000;
const LINK_CARD_MAX_HTML_BYTES = 512 * 1024;
const ZENN_HOME_OG_IMAGE = 'https://static.zenn.studio/images/logo-only-dark.png';
const LINK_CARD_IMAGE_OVERRIDES: Record<string, LinkCardImage> = {
  'https://www.gakushubunka.jp/bunsyokan/': {
    src: 'https://images.microcms-assets.io/assets/beb171ac9d7a445982b78157ed47410c/453cfadb95c84537b07e6e0fb2727a2a/IMG_1833.jpg',
    kind: 'og'
  }
};

function decodeHtmlAttribute(value: string) {
  return value
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&#x27;/gi, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>');
}

function htmlAttribute(tag: string, name: string) {
  const escapedName = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = tag.match(new RegExp(`\\b${escapedName}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i'));
  const value = match?.[1] ?? match?.[2] ?? match?.[3];
  return value === undefined ? '' : decodeHtmlAttribute(value);
}

function isGoogleMapsUrl(value: string) {
  const url = safeRemoteUrl(value);
  if (!url) return false;
  const hostname = url.hostname.toLowerCase();
  if (hostname === 'maps.app.goo.gl' || (hostname === 'goo.gl' && url.pathname.toLowerCase().startsWith('/maps'))) return true;
  if (/^maps\.google\.[a-z.]+$/.test(hostname)) return true;
  const googleHost = /^(?:www\.)?google\.[a-z.]+$/.test(hostname) || /^www\.google\.[a-z.]+$/.test(hostname);
  return googleHost && url.pathname.toLowerCase().startsWith('/maps');
}

function safeRemoteUrl(value: string, base?: string) {
  try {
    const url = new URL(value, base);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return null;
    const hostname = url.hostname.toLowerCase().replace(/^\[|\]$/g, '');
    if (!hostname || hostname === 'localhost' || hostname.endsWith('.localhost') || hostname.endsWith('.local') || hostname.endsWith('.internal')) return null;
    if (/^(0|10|127|169\.254|192\.168|224|2[3-5][0-9])\./.test(hostname)) return null;
    const private172 = hostname.match(/^172\.(\d+)\./);
    if (private172 && Number(private172[1]) >= 16 && Number(private172[1]) <= 31) return null;
    if (hostname === '::1' || hostname.startsWith('fc') || hostname.startsWith('fd') || hostname.startsWith('fe80:')) return null;
    return url;
  } catch {
    return null;
  }
}

async function readLimitedHtml(response: Response) {
  const contentLength = Number(response.headers.get('content-length') || 0);
  if (contentLength > LINK_CARD_MAX_HTML_BYTES || !response.body) return '';

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let html = '';
  let bytesRead = 0;
  while (bytesRead < LINK_CARD_MAX_HTML_BYTES) {
    const { done, value } = await reader.read();
    if (done) break;
    const remaining = LINK_CARD_MAX_HTML_BYTES - bytesRead;
    const chunk = value.subarray(0, remaining);
    bytesRead += chunk.byteLength;
    html += decoder.decode(chunk, { stream: bytesRead < LINK_CARD_MAX_HTML_BYTES });
    if (chunk.byteLength < value.byteLength) {
      await reader.cancel();
      break;
    }
  }
  html += decoder.decode();
  return html;
}

async function fetchLinkCardImage(pageHref: string): Promise<LinkCardImage | null> {
  let pageUrl = safeRemoteUrl(pageHref);
  if (!pageUrl) return null;
  const isMapLink = isGoogleMapsUrl(pageHref);
  const timeoutMs = isMapLink ? GOOGLE_MAPS_FETCH_TIMEOUT_MS : LINK_CARD_FETCH_TIMEOUT_MS;
  if (pageUrl.hostname === 'zenn.dev' && pageUrl.pathname === '/') {
    return { src: ZENN_HOME_OG_IMAGE, kind: 'og' };
  }

  try {
    let response: Response | null = null;
    for (let redirects = 0; redirects <= 3; redirects += 1) {
      response = await fetch(pageUrl, {
        headers: { Accept: 'text/html,application/xhtml+xml' },
        redirect: 'manual',
        signal: AbortSignal.timeout(timeoutMs)
      });
      if (response.status < 300 || response.status >= 400) break;
      const location = response.headers.get('location');
      if (!location || redirects === 3) return null;
      const redirectedUrl = safeRemoteUrl(location, pageUrl.href);
      if (!redirectedUrl) return null;
      pageUrl = redirectedUrl;
    }

    if (!response?.ok || !/html/i.test(response.headers.get('content-type') || '')) return null;
    const html = await readLimitedHtml(response);
    const tags = html.match(/<(?:meta|link)\b[^>]*>/gi) || [];
    const metaImage = (tag: string, key: 'property' | 'name', value: string) =>
      tags.find(item => htmlAttribute(item, key).toLowerCase() === value)?.match(/^<meta\b/i)
        ? htmlAttribute(tags.find(item => htmlAttribute(item, key).toLowerCase() === value) || '', 'content')
        : '';

    const mapOgImage = isMapLink
      ? htmlAttribute(tags.find(item => /^<meta\b/i.test(item) && htmlAttribute(item, 'property').toLowerCase() === 'og:image') || '', 'content')
      : '';
    const ogImage = mapOgImage || metaImage('property', 'og:image') || metaImage('property', 'og:image:url') || metaImage('name', 'twitter:image');
    const faviconTag = tags.find(tag => /^<link\b/i.test(tag) && /(?:^|\s)icon(?:\s|$)/i.test(htmlAttribute(tag, 'rel')));
    const favicon = faviconTag ? htmlAttribute(faviconTag, 'href') : '';
    const resolvedOgImage = ogImage ? safeRemoteUrl(ogImage, pageUrl.href) : null;
    if (resolvedOgImage) return { src: resolvedOgImage.href, kind: 'og' };
    if (isMapLink) return null;
    const resolvedFavicon = favicon ? safeRemoteUrl(favicon, pageUrl.href) : null;
    return resolvedFavicon ? { src: resolvedFavicon.href, kind: 'icon' } : null;
  } catch {
    return null;
  }
}

function standaloneLinkHrefs(html: string) {
  const hrefs = new Set<string>();
  const paragraphs = html.match(/<p\b[^>]*>[\s\S]*?<\/p>/gi) || [];
  for (const paragraph of paragraphs) {
    const anchors = paragraph.match(/<a\b[^>]*>/gi) || [];
    const onlyAnchor = paragraph.match(/^<p\b[^>]*>\s*(<a\b[\s\S]*?<\/a>)\s*<\/p>$/i);
    if (anchors.length !== 1 || !onlyAnchor) continue;
    const rawHref = htmlAttribute(onlyAnchor[1], 'href');
    const url = safeRemoteUrl(rawHref);
    if (url) hrefs.add(url.href);
  }
  return [...hrefs].slice(0, 20);
}

export async function getStandaloneLinkCardImages(html: string): Promise<Record<string, LinkCardImage>> {
  const hrefs = standaloneLinkHrefs(html);
  const metadata = await Promise.all(hrefs.map(href => {
    const override = LINK_CARD_IMAGE_OVERRIDES[href];
    if (override) return [href, override] as const;
    let cached = linkCardMetadataCache.get(href);
    if (!cached) {
      cached = fetchLinkCardImage(href);
      linkCardMetadataCache.set(href, cached);
    }
    return cached.then(image => [href, image] as const);
  }));
  return Object.fromEntries(metadata.filter((entry): entry is readonly [string, LinkCardImage] => Boolean(entry[1])));
}

export function excerptFromArticle(article: { excerpt?: string; content?: string }, fallback = SITE_DESCRIPTION) {
  const source = stripHtml(article.excerpt || article.content || '') || fallback;
  return source.length > 155 ? `${source.slice(0, 152)}...` : source;
}

export function articleId(article: { slug?: string; id?: string }) {
  return String(article.slug || article.id || '');
}

export function articlePath(article: { slug?: string; id?: string }) {
  return `/articles/${encodeURIComponent(articleId(article))}/`;
}

export function categoryPath(category: string) {
  return `/categories/${encodeURIComponent(category)}/`;
}

export function categoryName(article: { category?: string | { name?: string; id?: string } }) {
  const category = article.category;
  if (!category) return '';
  if (typeof category === 'object') return category.name || category.id || '';
  return category;
}

export function categoryKeyForArticle(article: { category?: string | { name?: string; id?: string } }) {
  const current = categoryName(article);
  const matched = CATEGORIES.find(category =>
    category.cmsNames.includes(current) || category.key === current
  );
  return matched?.key || current;
}
