/**
 * Comment pain scorer v4 — detektuje problematične komentare za Skool kreatore.
 * Vraća strukturirani objekat sa score-om, kategorijom i matched patternima.
 */

const PAIN_PATTERNS = [
  // ── Questions (confusion = unresolved creator pain) ──────────────────────────
  { re: /\?/g,                                            score: 12, cat: 'Question' },
  { re: /how (do|can|should|would) (i|you|we)\b/i,       score: 18, cat: 'How-To Question' },
  { re: /is (there|it possible|there a way)\b/i,         score: 20, cat: 'Feature Query' },
  { re: /does (skool|it|this)\s+(have|support|allow)/i,  score: 22, cat: 'Feature Query' },
  { re: /can (you|skool|it)\s+(do|export|send|track)/i,  score: 20, cat: 'Capability Query' },
  { re: /what (is|are|about)\s+the\s+(best|way)/i,       score: 14, cat: 'Best Practice Query' },

  // ── Blockers / not working ───────────────────────────────────────────────────
  { re: /can'?t\s+\w+/i,                                 score: 25, cat: 'Blocked' },
  { re: /(doesn'?t|won'?t|can'?t)\s+(work|let|allow|support|track|export)/i, score: 28, cat: 'Not Working' },
  { re: /not\s+(working|possible|available|supported|there)/i, score: 25, cat: 'Not Working' },
  { re: /(broken|glitch|bug|error|crash|freeze)/i,       score: 30, cat: 'Technical Issue' },
  { re: /keeps\s+(crashing|freezing|failing|breaking)/i, score: 28, cat: 'Technical Issue' },
  { re: /no\s+(way|option|feature|setting|integration)\s+to/i, score: 25, cat: 'Missing Feature' },

  // ── Frustration / sentiment ─────────────────────────────────────────────────
  { re: /(frustrated|frustrating|annoying|annoyed|nightmare|horrible)/i, score: 28, cat: 'Frustrated' },
  { re: /(waste|wasted|wasting)\s+(of\s+)?(time|money|\$)/i,             score: 25, cat: 'Waste' },
  { re: /\$\d+.*month.*wast|\$\d+.*wast/i,                               score: 30, cat: 'Money Waste' },
  { re: /hours?\s+(a\s+)?(day|week)\s+(doing|on|just)/i,                 score: 28, cat: 'Time Waste' },
  { re: /(ridiculous|unacceptable|terrible|awful|disaster)/i,            score: 22, cat: 'Negative Sentiment' },
  { re: /biggest\s+(problem|issue|mistake|regret)/i,                     score: 25, cat: 'Regret' },

  // ── Feature requests / wishes ────────────────────────────────────────────────
  { re: /(wish|hope|would be nice|should have|needs to|missing)\s+\w+/i, score: 20, cat: 'Feature Request' },
  { re: /please\s+(add|fix|implement|build|create)/i,                    score: 22, cat: 'Feature Request' },
  { re: /when will (skool|they|you)\s+(add|fix|build|release)/i,         score: 25, cat: 'Feature Request' },
  { re: /need(s?)\s+(a|an|the)?\s+(way|feature|option|integration)/i,    score: 20, cat: 'Feature Request' },

  // ── Churn / leaving signals ──────────────────────────────────────────────────
  { re: /(leaving|left|quit|cancel(l?ed|ing)?|unsubscrib)\s+(skool|platform|community)/i, score: 35, cat: 'Churn' },
  { re: /(switched|switching|migrat|moved|moving)\s+(to|from|away)/i,    score: 30, cat: 'Migration' },
  { re: /(back to|returned to|went back|going back to)/i,                score: 28, cat: 'Revert' },
  { re: /not worth\s+(it|the price|the money|\$)/i,                      score: 28, cat: 'Not Worth It' },
  { re: /cancel(l?ed)? my\s+(subscription|account|membership)/i,         score: 35, cat: 'Cancelled' },

  // ── Community engagement pain ────────────────────────────────────────────────
  { re: /ghost\s+town/i,                                                  score: 35, cat: 'Ghost Town' },
  { re: /nobody\s+(posts?|engages?|responds?|comments?)/i,               score: 32, cat: 'No Engagement' },
  { re: /members?\s+(aren'?t|not|never|stopped)\s+(posting|engaging|active|coming)/i, score: 32, cat: 'No Engagement' },
  { re: /lost\s+\d+\s*members?/i,                                         score: 35, cat: 'Member Loss' },
  { re: /\d+\s*members?\s*(left|leaving|churned|quit)/i,                  score: 35, cat: 'Member Loss' },
  { re: /(retention|engagement)\s+(problem|issue|dropping|sucks)/i,       score: 28, cat: 'Retention Problem' },
  { re: /free\s+(members?|tier)\s+(never|don'?t|won'?t)\s+(upgrade|convert|pay)/i, score: 30, cat: 'Conversion Problem' },

  // ── Platform comparisons ─────────────────────────────────────────────────────
  { re: /(kajabi|circle\.so|mighty networks|teachable|thinkific|discord|gohighlevel)/i, score: 12, cat: 'Competitor Mention' },
  { re: /vs\s+(kajabi|circle|mighty|teachable|discord|slack)/i,           score: 15, cat: 'Comparison' },
  { re: /(better|worse|cheaper|more expensive) than\s+(skool|kajabi|circle)/i, score: 18, cat: 'Comparison' },

  // ── Technical integration pain ───────────────────────────────────────────────
  { re: /(zapier|make\.com|automation|webhook|api)\s+(not|doesn'?t|broken|issue)/i, score: 28, cat: 'Integration Problem' },
  { re: /(email|crm|activecampaign|mailchimp|ghl|gohighlevel)\s+(integration|connect|sync)/i, score: 18, cat: 'Integration Query' },
  { re: /can'?t\s+(export|collect|get|find|pull)\s+(email|data|member)/i, score: 30, cat: 'Data Access Problem' },
  { re: /(analytics|dashboard|metrics|stats)\s+(missing|sucks|bad|limited|basic)/i, score: 25, cat: 'Analytics Problem' },
  { re: /doing\s+(this|it|everything)\s+manually/i,                       score: 28, cat: 'Manual Work' },
  { re: /no\s+(automation|auto|automated)/i,                              score: 22, cat: 'No Automation' },

  // ── Skool bonus ──────────────────────────────────────────────────────────────
  { re: /skool/i,                                                          score: 8,  cat: 'Skool Mention' },
  { re: /(rented\s+land|black\s+box|leaky\s+bucket)/i,                    score: 25, cat: 'Platform Risk' },
];

const PRAISE_PATTERNS = [
  /love (this|skool|it)/i, /amazing (platform|community|tool)/i,
  /best (platform|tool|community)/i, /highly recommend/i,
  /game changer/i, /changed my (life|business)/i,
];

export function scoreComment(text) {
  if (!text || text.length < 15) {
    return { score: 0, signal: 'neutral', categories: [], is_pain: false, is_question: false };
  }

  let totalScore = 0;
  const categories = new Set();
  const matchedPatterns = [];

  for (const { re, score, cat } of PAIN_PATTERNS) {
    const matches = text.match(re);
    if (matches) {
      totalScore += Math.min(matches.length, 2) * score;
      categories.add(cat);
      matchedPatterns.push(cat);
    }
  }

  const isPraise = PRAISE_PATTERNS.some(p => p.test(text));
  if (isPraise && categories.size <= 1) totalScore = Math.max(0, totalScore - 20);

  if (text.length > 200) totalScore += 5;
  if (text.length > 400) totalScore += 5;

  const clampedScore = Math.min(totalScore, 100);

  return {
    score:      clampedScore,
    signal:     clampedScore >= 50 ? 'high_pain' : clampedScore >= 25 ? 'medium_pain' : clampedScore >= 8 ? 'low_signal' : 'neutral',
    categories: [...new Set(matchedPatterns)].slice(0, 5),
    is_pain:    clampedScore >= 20,
    is_question: text.includes('?'),
    is_praise:  isPraise,
  };
}
