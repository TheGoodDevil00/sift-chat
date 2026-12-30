import { describe, it, expect } from 'vitest';
import {
  extractFactualClaims,
  evaluateClaimAgainstPassage,
  verifyResponseClaims,
} from '@/lib/citations/claim-verifier';

describe('Claim-Level Citation Verification', () => {
  it('extracts factual claims from both prose and markdown tables while ignoring Sources footer', () => {
    const markdown = `
Supabase Pro starts at $25/month base ([Supabase](https://supabase.com/pricing)).

| Plan | Monthly Price |
| --- | --- |
| Neon Scale | $69/month ([Neon](https://neon.tech/pricing)) |

### Sources
- https://supabase.com/pricing
`;

    const claims = extractFactualClaims(markdown);
    expect(claims).toHaveLength(2);
    expect(claims[0].citedUrls).toContain('https://supabase.com/pricing');
    expect(claims[1].claim).toContain('Neon Scale');
    expect(claims[1].citedUrls).toContain('https://neon.tech/pricing');
  });

  it('marks matching pricing and terms as SUPPORTED with high confidence', () => {
    const result = verifyResponseClaims(
      'Supabase Pro costs $25/month base with compute credits ([Supabase](https://supabase.com/pricing)).',
      [
        {
          url: 'https://supabase.com/pricing',
          evidenceText:
            'Supabase Pro plan starts at $25/month base and includes monthly compute credits and daily backups.',
        },
      ]
    );

    expect(result.overallState).toBe('SUPPORTED');
    expect(result.supportedCount).toBe(1);
    expect(result.flaggedCount).toBe(0);
    expect(result.claims[0].verification.status).toBe('verified');
    expect(result.claims[0].citations[0].support_status).toBe('supported');
  });

  it('flags CONTRADICTED on both numeric price mismatch and availability polarity inversion', () => {
    const priceConflict = evaluateClaimAgainstPassage(
      'HubSpot Sales Hub Starter costs $50/seat/month.',
      'HubSpot Sales Hub Starter starts at $20/seat/month billed annually.'
    );
    expect(priceConflict.status).toBe('contradicted');

    const polarityConflict = evaluateClaimAgainstPassage(
      'Gemini Carbon is available on the free tier for developers.',
      'Gemini Carbon is not available on the Free tier. Paid tier pricing is $4 per 1M input tokens.'
    );
    expect(polarityConflict.status).toBe('contradicted');
  });

  it('marks unsupported claims and ungrounded citations as INSUFFICIENT and flagged', () => {
    const result = verifyResponseClaims(
      'AcmeDB Enterprise guarantees 99.999% uptime at $499/month ([Acme](https://acmedb.example/blog)).',
      [
        {
          url: 'https://acmedb.example/blog',
          evidenceText: 'AcmeDB released dark mode in its web dashboard this week.',
        },
      ]
    );

    expect(result.overallState).toBe('INSUFFICIENT');
    expect(result.insufficientCount).toBe(1);
    expect(result.flaggedCount).toBe(1);
    expect(result.claims[0].verification.flagged).toBe(true);

    const ungrounded = verifyResponseClaims(
      'Fabricated tool costs $99/month ([Fake](https://not-retrieved.example/pricing)).',
      []
    );
    expect(ungrounded.overallState).toBe('INSUFFICIENT');
    expect(ungrounded.claims[0].citations[0].evidence).toContain('ungrounded');
  });
});
