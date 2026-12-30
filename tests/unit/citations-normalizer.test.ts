import { describe, it, expect } from 'vitest';
import {
  isValidHttpUrl,
  getCanonicalUrl,
  normalizeSources,
  extractCitationsFromText,
  extractCitationsWithAudit,
} from '@/lib/citations/normalize';

describe('Citations and Source Grounding', () => {
  it('allows only HTTP/HTTPS schemes and rejects dangerous schemes', () => {
    expect(isValidHttpUrl('https://stripe.com/pricing')).toBe(true);
    expect(isValidHttpUrl('http://example.com')).toBe(true);
    expect(isValidHttpUrl('javascript:alert(1)')).toBe(false);
    expect(isValidHttpUrl('data:text/html;base64,abc')).toBe(false);
    expect(isValidHttpUrl('file:///etc/passwd')).toBe(false);
    expect(isValidHttpUrl('')).toBe(false);
  });

  it('canonicalizes URLs by stripping tracking params, fragments, and trailing slashes', () => {
    expect(
      getCanonicalUrl('https://supabase.com/pricing/?utm_source=twitter&utm_medium=social#faq')
    ).toBe('https://supabase.com/pricing');

    const normalized = normalizeSources(
      [
        { url: 'https://hubspot.com/pricing?utm_source=google', title: 'Pricing 1' },
        { url: 'https://hubspot.com/pricing', title: 'Pricing 2' },
        { url: 'https://hubspot.com/about', title: 'About' },
      ],
      'msg-1'
    );
    expect(normalized.map((s) => s.canonical_url)).toEqual([
      'https://hubspot.com/pricing',
      'https://hubspot.com/about',
    ]);
  });

  it('audits accepted and rejected citations strictly against consulted evidence', () => {
    const text =
      'Supabase Pro is $25/mo per https://supabase.com/pricing. Also see [Neon](https://neon.tech/pricing) and unconsulted https://invented.example/pricing.';
    const consulted = [
      { url: 'https://supabase.com/pricing', title: 'Supabase Pricing' },
      { url: 'https://neon.tech/pricing', title: 'Neon Pricing' },
    ];

    const audit = extractCitationsWithAudit(text, 'msg-1', consulted);
    expect(audit.citations.map((c) => c.canonical_url)).toEqual([
      'https://neon.tech/pricing',
      'https://supabase.com/pricing',
    ]);

    const accepted = audit.decisions.filter((d) => d.decision === 'accepted');
    const rejected = audit.decisions.filter((d) => d.decision === 'rejected');
    expect(accepted).toHaveLength(2);
    expect(rejected).toHaveLength(1);
    expect(rejected[0].canonicalUrl).toBe('https://invented.example/pricing');
    expect(rejected[0].reason).toBe('url_not_in_consulted_evidence');
  });

  it('drops every citation when no evidence was consulted or only a different page on the same domain was consulted', () => {
    const text =
      'Per [HubSpot Pricing](https://hubspot.com/pricing) and https://close.com/pricing, prices changed.';

    expect(extractCitationsFromText(text, 'msg-empty', [])).toEqual([]);
    expect(
      extractCitationsFromText(text, 'msg-domain-only', [
        { url: 'https://hubspot.com/blog', title: 'HubSpot Blog' },
      ])
    ).toEqual([]);
  });
});
