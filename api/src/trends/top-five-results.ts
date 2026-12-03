import { isIP } from 'node:net';
import { z } from 'zod';
import { extractWebEvidence, sourceKey, webObservedAt } from '../source-evidence.js';
import { outputJSON } from './provider.js';

export const webSearchSources = 'web_search_call.action.sources';

export interface Source {
  url: string;
  title: string;
  excerpt: string;
  checked_at: string;
  provider: 'Firecrawl' | 'OpenAI Web Search';
}
export interface EvidenceStep {
  state: 'started' | 'done';
  sources: Source[];
  warning?: string;
  stop_firecrawl?: boolean;
}

const ideas = z.object({
  ideas: z
    .array(
      z.object({
        title: z.string().trim().min(1).max(220),
        reason: z.string().trim().min(1).max(550),
        urls: z.array(z.string()).max(4),
      })
    )
    .max(5),
});

export function publicLink(raw: string) {
  try {
    const u = new URL(raw);
    if (
      !['https:', 'http:'].includes(u.protocol) ||
      u.username ||
      u.password ||
      u.port ||
      isIP(u.hostname.replace(/^\[|\]$/g, '')) ||
      !u.hostname.includes('.') ||
      /\.(?:local|internal|localhost)$/i.test(u.hostname)
    )
      return '';
    return sourceKey(u.href);
  } catch {
    return '';
  }
}

export function firecrawlSources(steps: Record<string, EvidenceStep>) {
  const sources = new Map<string, Source>();
  // A saved page read has a better excerpt than the search hit. Keep the search order stable for F1, F2, ...
  for (const step of [
    steps.search,
    ...Object.entries(steps)
      .filter(([k]) => k !== 'search')
      .map(([, v]) => v),
  ]) {
    for (const s of step?.sources || []) {
      const url = publicLink(s.url);
      if (url) sources.set(url, { ...s, url });
    }
  }
  return [...sources.values()];
}

// Citation metadata belongs to the idea whose quoted text it actually annotates. Never attach
// all tool URLs to every idea or infer the identity of a page from a similar domain.
function annotatedLinks(parts: any[], fields: string[]) {
  const urls: string[] = [];
  for (const part of parts) {
    if (!part.annotations?.length || typeof part.text !== 'string') continue;
    const spans = fields.flatMap((field) => {
      if (!field) return [];
      const token = JSON.stringify(field),
        start = part.text.indexOf(token);
      if (start < 0 || part.text.indexOf(token, start + token.length) >= 0) return [];
      return [{ start: start + 1, end: start + token.length - 1 }];
    });
    for (const a of part.annotations) {
      if (
        a?.type === 'url_citation' &&
        Number.isInteger(a.start_index) &&
        Number.isInteger(a.end_index) &&
        a.end_index > a.start_index &&
        spans.some((s) => a.start_index >= s.start && a.end_index <= s.end)
      )
        urls.push(a.url);
    }
  }
  return urls;
}

export function rankedWebResults(
  steps: Record<string, EvidenceStep>,
  response: any,
  model: string,
  retrieved?: any
) {
  const fc = firecrawlSources(steps);
  const original = extractWebEvidence(response);
  const extra = retrieved ? extractWebEvidence(retrieved) : original;
  const web = new Map<string, Source>();
  for (const s of [...original.sources, ...extra.sources]) {
    const url = publicLink(s.url);
    if (url)
      web.set(url, {
        url,
        title: s.title || web.get(url)?.title || url,
        excerpt: '',
        checked_at: webObservedAt(response),
        provider: 'OpenAI Web Search',
      });
  }
  const observed = new Map([...web]);
  for (const source of fc) observed.set(source.url, source);
  const sourceRef = (s: Source) => ({
    url: s.url,
    title: s.title,
    checked_at: s.checked_at,
    provider: s.provider,
  });
  const generated = ideas.parse(outputJSON(response)).ideas;
  const parts = [...(response.output || []), ...(retrieved?.output || [])]
    .filter((o: any) => o.type === 'message')
    .flatMap((o: any) => o.content || []);
  const seen = new Set<string>();
  const ranked = generated.flatMap((idea) => {
    const urls = [...idea.urls, ...annotatedLinks(parts, [idea.title, idea.reason, ...idea.urls])];
    const refs = new Map<string, ReturnType<typeof sourceRef>>();
    for (const raw of urls) {
      const id = /^F([1-5])$/.exec(raw);
      const s = id ? fc[Number(id[1]) - 1] : observed.get(publicLink(raw));
      if (s) refs.set(s.url, sourceRef(s));
    }
    const key = idea.title.normalize('NFKC').toLowerCase().replace(/\s+/g, ' ');
    if (!refs.size || seen.has(key)) return [];
    seen.add(key);
    return [{ title: idea.title, reason: idea.reason, sources: [...refs.values()] }];
  });
  const warnings = [
    ...new Set(
      Object.values(steps).flatMap((s) => {
        if (!s.warning) return [];
        const status = /Firecrawl HTTP (\d{3})/.exec(s.warning)?.[1];
        return [status ? firecrawlHttpWarning(Number(status), fc.length > 0) : s.warning];
      })
    ),
  ];
  const webSearches = Math.max(original.searches, extra.searches);
  return {
    status: ranked.length === 5 ? 'done' : 'partial',
    evidence_count: observed.size,
    eligible_count: ranked.length,
    details: {
      engine: 'web_top5',
      model,
      ranked,
      warnings,
      web_searches: webSearches,
      source_report: {
        firecrawl_sources: fc.length,
        openai_sources: web.size,
        openai_searches: webSearches,
        proposed: generated.length,
      },
      // Useful when the specific request (e.g. a time window or metric) cannot be substantiated.
      // These are consulted pages, separate from ranked ideas and their supporting citations.
      source_leads: ranked.length
        ? []
        : [...new Map([...web, ...fc.map((s) => [s.url, s] as const)]).values()].slice(0, 5).map(sourceRef),
      web_sources: [
        ...new Map(
          ranked.flatMap((i) =>
            i.sources.map((s) => [s.url, { ...s, last_verified: s.checked_at, platform: 'web' }] as const)
          )
        ).values(),
      ],
      web_summary: ranked.map((i) => i.title).join('\n'),
    },
  };
}

export function firecrawlHttpWarning(status: number, hasSearchResults: boolean) {
  const what = hasSearchResults ? 'Firecrawl อ่านบางหน้าไม่ได้' : 'Firecrawl ค้นข้อมูลไม่ได้';
  return what + ' (HTTP ' + status + ')';
}
