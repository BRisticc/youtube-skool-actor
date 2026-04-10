/**
 * scorer.js — YouTube Skool Actor
 */

const SKOOL_AMPLIFIERS = [
  { pattern: /\d+\s*members?\s*(left|leaving|gone)/i,          weight: 20 },
  { pattern: /nobody\s+(posts?|engages?|responds?)/i,           weight: 18 },
  { pattern: /can'?t\s+(collect|find|get|send)\s+email/i,       weight: 16 },
  { pattern: /hours?\s+(a\s+)?week/i,                           weight: 15 },
  { pattern: /manually\s+(every|doing|sending)/i,               weight: 14 },
  { pattern: /skool\s+(doesn'?t|can'?t|has\s+no)/i,            weight: 16 },
  { pattern: /wish\s+skool\s+(had|would|could)/i,               weight: 14 },
  { pattern: /after\s+\d+\s+months?\s+still/i,                 weight: 18 },
  { pattern: /the\s+problem\s+(is|nobody\s+talks)/i,            weight: 15 },
  { pattern: /40%|50%|60%.*never\s+(came\s+back|return)/i,     weight: 20 },
  { pattern: /ghost\s+town/i,                                   weight: 18 },
  { pattern: /rented\s+land/i,                                  weight: 18 },
  { pattern: /leaky\s+bucket/i,                                 weight: 16 },
];

export const CATEGORIES = {
  'Onboarding & Engagement':   ['onboard', 'welcome', 'engage', 'nobody posts', 'ghost town', 'new member', 'activate'],
  'Churn & Retention':         ['churn', 'leaving', 'cancel', 'quit', 'retention', 'drop off', 'losing members'],
  'Email & CRM Integration':   ['email', 'crm', 'activecampaign', 'ghl', 'mailchimp', 'collect email', 'zapier'],
  'Platform Limitations':      ['limitation', "can't", 'missing', 'wish skool', 'no way to', 'manually'],
  'Funnel Architecture':        ['funnel', 'landing page', 'upsell', 'free to paid', 'conversion'],
  'Automation & Integrations': ['automate', 'automation', 'webhook', 'make.com', 'zapier', 'api'],
  'Analytics & Reporting':     ['analytics', 'dashboard', 'report', 'metrics', 'stats'],
};

export function scoreComment(text, userPainWords) {
  if (!text) return { painScore: 0, signal: '🔵 Low', isQuestion: false, matchedWords: [], amplifiers: [] };
  const lower = text.toLowerCase();
  const matchedWords    = userPainWords.filter(w => lower.includes(w.toLowerCase()));
  const ampMatches      = SKOOL_AMPLIFIERS.filter(a => a.r ? a.r.test(text) : a.pattern.test(text));
  const ampScore        = ampMatches.reduce((s, a) => s + a.weight, 0);
  const bonus =
    (/skool/i.test(text)  ? 8  : 0) +
    (text.includes('?')   ? 7  : 0) +
    (/\d+/.test(text)     ? 5  : 0) +
    (/\$\d+/.test(text)   ? 10 : 0);
  const score = Math.min(matchedWords.length * 13 + ampScore + bonus, 100);
  return {
    painScore:    score,
    signal:       score >= 50 ? '🔥 High' : score >= 25 ? '🟡 Medium' : '🔵 Low',
    isQuestion:   text.includes('?'),
    matchedWords: matchedWords.slice(0, 6),
    amplifiers:   ampMatches.map(a => (a.r || a.pattern).source).slice(0, 4),
  };
}

export function categorize(text) {
  const lower = text.toLowerCase();
  let best = { cat: 'General / Other', score: 0 };
  for (const [cat, kws] of Object.entries(CATEGORIES)) {
    const s = kws.filter(kw => lower.includes(kw)).length;
    if (s > best.score) best = { cat, score: s };
  }
  return best.cat;
}

export function extractVocQuotes(text, userPainWords, max = 5) {
  if (!text) return [];
  return text
    .split(/(?<=[.!?])\s+/)
    .map(s => s.trim())
    .filter(s => s.length > 28 && s.length < 280)
    .filter(s => {
      const lower = s.toLowerCase();
      return userPainWords.some(w => lower.includes(w.toLowerCase())) ||
             SKOOL_AMPLIFIERS.some(a => (a.r || a.pattern).test(s)) ||
             /skool|members?|community/i.test(s);
    })
    .slice(0, max);
}
