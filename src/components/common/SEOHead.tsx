import React, { useEffect } from 'react';

export interface SEOHeadProps {
  title?: string;
  rawTitle?: boolean;
  description?: string;
  canonicalPath?: string;
  ogType?: 'website' | 'article';
  ogImage?: string;
  faviconHref?: string;
  jsonLd?: Record<string, unknown> | Array<Record<string, unknown>>;
  noindex?: boolean;
}

const DEFAULT_TITLE = 'ChatLustora – Bangla, Desi & International Chat Rooms';
const DEFAULT_DESC =
  'Join ChatLustora for Bangla, Bengali, Desi and international chat rooms. Meet new people, make friends and enjoy global conversations in a welcoming 18+ online community.';
const BASE_DOMAIN = 'https://chatlustora.com';
const DEFAULT_OG_IMAGE = 'https://chatlustora.com/logo.png';
const DEFAULT_FAVICON = '/favicon.ico';

export const SEOHead: React.FC<SEOHeadProps> = ({
  title,
  rawTitle = false,
  description,
  canonicalPath = '',
  ogType = 'website',
  ogImage = DEFAULT_OG_IMAGE,
  faviconHref,
  jsonLd,
  noindex = false,
}) => {
  const fullTitle = title
    ? rawTitle || title.includes('ChatLustora')
      ? title
      : `${title} | ChatLustora`
    : DEFAULT_TITLE;
  const metaDesc = description || DEFAULT_DESC;

  // Sanitize canonical URL: ensure leading slash, remove query params, avoid double slashes, retain single '/' for root
  let cleanPath = canonicalPath.split('?')[0].split('#')[0];
  if (!cleanPath.startsWith('/')) {
    cleanPath = `/${cleanPath}`;
  }
  if (cleanPath.length > 1 && cleanPath.endsWith('/')) {
    cleanPath = cleanPath.slice(0, -1);
  }
  const canonicalUrl = `${BASE_DOMAIN}${cleanPath}`;

  useEffect(() => {
    // 1. Update Title
    document.title = fullTitle;

    // 2. Push SPA virtual pageview to Google Tag Manager dataLayer
    if (typeof window !== 'undefined') {
      const win = window as any;
      win.dataLayer = win.dataLayer || [];
      win.dataLayer.push({
        event: 'virtual_pageview',
        page_location: canonicalUrl,
        page_path: cleanPath,
        page_title: fullTitle,
      });
    }

    // 3. Helper to set or create meta tag
    const setMetaTag = (attribute: 'name' | 'property', attrValue: string, content: string) => {
      let element = document.querySelector(`meta[${attribute}="${attrValue}"]`) as HTMLMetaElement | null;
      if (!element) {
        element = document.createElement('meta');
        element.setAttribute(attribute, attrValue);
        document.head.appendChild(element);
      }
      element.content = content;
    };

    // Standard Meta
    setMetaTag('name', 'description', metaDesc);
    setMetaTag('name', 'robots', noindex ? 'noindex, nofollow' : 'index, follow');

    // OpenGraph
    setMetaTag('property', 'og:title', fullTitle);
    setMetaTag('property', 'og:description', metaDesc);
    setMetaTag('property', 'og:type', ogType);
    setMetaTag('property', 'og:url', canonicalUrl);
    setMetaTag('property', 'og:site_name', 'ChatLustora');
    setMetaTag('property', 'og:image', ogImage);

    // Twitter Card
    setMetaTag('name', 'twitter:card', 'summary_large_image');
    setMetaTag('name', 'twitter:title', fullTitle);
    setMetaTag('name', 'twitter:description', metaDesc);
    setMetaTag('name', 'twitter:image', ogImage);

    // Canonical Link
    let canonicalLink = document.querySelector('link[rel="canonical"]') as HTMLLinkElement | null;
    if (!canonicalLink) {
      canonicalLink = document.createElement('link');
      canonicalLink.setAttribute('rel', 'canonical');
      document.head.appendChild(canonicalLink);
    }
    canonicalLink.href = canonicalUrl;

    // JSON-LD Structured Data
    const scriptId = 'chatlustora-jsonld-schema';
    let scriptTag = document.getElementById(scriptId) as HTMLScriptElement | null;
    if (jsonLd) {
      if (!scriptTag) {
        scriptTag = document.createElement('script');
        scriptTag.id = scriptId;
        scriptTag.type = 'application/ld+json';
        document.head.appendChild(scriptTag);
      }
      scriptTag.textContent = JSON.stringify(jsonLd);
    } else if (scriptTag) {
      scriptTag.remove();
    }
  }, [fullTitle, metaDesc, canonicalUrl, cleanPath, ogType, ogImage, jsonLd, noindex]);

  // Route-scoped favicon swap (restores default Community favicon when leaving route)
  useEffect(() => {
    if (!faviconHref || typeof document === 'undefined') return;
    const iconLinks = Array.from(document.querySelectorAll('link[rel="icon"]')) as HTMLLinkElement[];
    const previousHrefs = iconLinks.map((el) => ({
      el,
      href: el.getAttribute('href') || DEFAULT_FAVICON,
      type: el.getAttribute('type'),
    }));

    if (iconLinks.length > 0) {
      iconLinks.forEach((link) => {
        link.href = faviconHref;
        if (faviconHref.endsWith('.svg')) {
          link.type = 'image/svg+xml';
        }
      });
    } else {
      const created = document.createElement('link');
      created.rel = 'icon';
      created.href = faviconHref;
      if (faviconHref.endsWith('.svg')) created.type = 'image/svg+xml';
      document.head.appendChild(created);
    }

    return () => {
      if (previousHrefs.length > 0) {
        previousHrefs.forEach(({ el, href, type }) => {
          el.href = href;
          if (type) el.type = type;
        });
      } else {
        const current = document.querySelector('link[rel="icon"]') as HTMLLinkElement | null;
        if (current) current.href = DEFAULT_FAVICON;
      }
    };
  }, [faviconHref]);

  return null;
};
