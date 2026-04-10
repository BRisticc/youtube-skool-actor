/**
 * Skool YouTube Research Actor  v4.0
 * =====================================
 * Dva načina kolekcije komentara:
 *  1. YouTube Internal API Intercept — hvata svaki ytInitialData i
 *     youtubei/v1/next response direktno kao strukturirani JSON
 *  2. DOM fallback — ako API intercept ne uhvati dovoljno komentara
 *
 * Svaki komentar se scoruje za creator pain signals (scorer.js).
 * 100+ targeted search queries (queries.js).
 * Čuva se SVE — filtriraj po pain_score u Dataset-u.
 */

import { Actor, log } from 'apify';
import { PuppeteerCrawler, sleep } from 'crawlee';
import { scoreComment } from './scorer.js';
import { SEARCH_QUERIES } from './queries.js';

await Actor.init();

const input = await Actor.getInput() ?? {};

const {
  searchQueries       = SEARCH_QUERIES,
  extraQueries        = [],
  maxVideosPerQuery   = 12,
  maxCommentsPerVideo = 300,         // intercept mode nema limit, ovo je DOM fallback limit
  minCommentLength    = 20,
  minPainScore        = 0,           // 0 = čuvaj SVE komentare, filtriraj u dataset-u
  saveOnlyPain        = false,       // true = čuvaj samo is_pain komentare
  collectReplies      = true,        // prikupi i replies na top komentare
  proxyConfig         = { useApifyProxy: true, apifyProxyGroups: ['RESIDENTIAL'] },
} = input;

const allQueries = [...new Set([...extraQueries, ...searchQueries])];

log.info(`=== Skool YouTube Research v4.0 ===`);
log.info(`Search queries: ${allQueries.length}`);
log.info(`Max videos/query: ${maxVideosPerQuery} | Max comments/video: ${maxCommentsPerVideo}`);
log.info(`Est. max videos: ${allQueries.length * maxVideosPerQuery}`);

const proxyConfiguration = await Actor.createProxyConfiguration(proxyConfig);
const seenVideoIds = new Set();

// ─── YouTube API Response Parser ──────────────────────────────────────────────

function parseYTCount(str) {
  if (!str) return 0;
  const s = String(str).trim();
  if (s.includes('K')) return Math.round(parseFloat(s) * 1000);
  if (s.includes('M')) return Math.round(parseFloat(s) * 1_000_000);
  return parseInt(s.replace(/\D/g, '')) || 0;
}

function extractCommentRenderer(cr) {
  if (!cr) return null;
  const runs = cr?.contentText?.runs ?? [];
  const text = runs.map(r => r.text ?? '').join('').trim();
  if (!text || text.length < 5) return null;

  return {
    id:          cr.commentId ?? '',
    text,
    author:      cr.authorText?.simpleText ?? cr.authorText?.runs?.[0]?.text ?? 'Anonymous',
    likes:       parseYTCount(cr.voteCount?.simpleText),
    reply_count: cr.replyCount ?? 0,
    published:   cr.publishedTimeText?.runs?.[0]?.text ?? '',
    is_pinned:   !!(cr.pinnedCommentBadge),
    is_hearted:  !!(cr.creatorHeart),
  };
}

function parseCommentBatch(json) {
  const comments = [];

  const endpoints = json?.onResponseReceivedEndpoints ?? [];
  for (const ep of endpoints) {
    const items =
      ep?.reloadContinuationItemsCommand?.continuationItems ??
      ep?.appendContinuationItemsAction?.continuationItems ?? [];

    for (const item of items) {
      // Top-level comment thread
      const thread = item?.commentThreadRenderer;
      if (thread) {
        const cr = thread?.comment?.commentRenderer;
        const parsed = extractCommentRenderer(cr);
        if (parsed) {
          parsed.is_reply = false;
          comments.push(parsed);
        }

        // Inline replies
        if (collectReplies) {
          const replyContents = thread?.replies?.commentRepliesRenderer?.contents ?? [];
          for (const rc of replyContents) {
            const rcr = rc?.commentRenderer;
            const parsedReply = extractCommentRenderer(rcr);
            if (parsedReply) {
              parsedReply.is_reply = true;
              parsedReply.reply_to = parsed?.id ?? '';
              comments.push(parsedReply);
            }
          }
        }
      }

      // Sometimes comments come in commentRenderer directly
      const directCr = item?.commentRenderer;
      if (directCr) {
        const parsed = extractCommentRenderer(directCr);
        if (parsed) {
          parsed.is_reply = false;
          comments.push(parsed);
        }
      }
    }
  }

  return comments;
}

// Extract video metadata from ytInitialData
function extractVideoMeta(ytInitialData) {
  try {
    const contents = ytInitialData?.contents?.twoColumnWatchNextResults
      ?.results?.results?.contents ?? [];

    let viewCount = '', likeCount = '', publishDate = '', description = '';

    for (const c of contents) {
      const primary = c?.videoPrimaryInfoRenderer;
      const secondary = c?.videoSecondaryInfoRenderer;

      if (primary) {
        const vcText = primary?.viewCount?.videoViewCountRenderer?.viewCount?.simpleText ?? '';
        viewCount = vcText;
        const dateText = primary?.dateText?.simpleText ?? '';
        publishDate = dateText;

        // Like count
        const likeBtn = primary?.videoActions?.menuRenderer?.topLevelButtons ?? [];
        for (const btn of likeBtn) {
          const label = btn?.segmentedLikeDislikeButtonViewModel?.likeButtonViewModel
            ?.likeButtonViewModel?.toggleButtonViewModel?.toggleButtonViewModel
            ?.defaultButtonViewModel?.buttonViewModel?.accessibilityText ?? '';
          if (label) { likeCount = label; break; }
        }
      }

      if (secondary) {
        const descRuns = secondary?.description?.runs ?? [];
        description = descRuns.map(r => r.text).join('').trim();
      }
    }

    return { viewCount, likeCount, publishDate, description };
  } catch {
    return { viewCount: '', likeCount: '', publishDate: '', description: '' };
  }
}

// ─── Crawler ──────────────────────────────────────────────────────────────────

const crawler = new PuppeteerCrawler({
  proxyConfiguration,
  maxConcurrency: 2,
  requestHandlerTimeoutSecs: 240,
  maxRequestRetries: 2,

  launchContext: {
    launchOptions: {
      headless: true,
      args: [
        '--no-sandbox', '--disable-setuid-sandbox',
        '--disable-dev-shm-usage', '--disable-gpu',
        '--window-size=1280,900', '--lang=en-US,en',
        '--disable-blink-features=AutomationControlled',
      ],
    },
  },

  // Anti-bot: disable webdriver flag
  preNavigationHooks: [async ({ page }) => {
    await page.evaluateOnNewDocument(() => {
      Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
      window.chrome = { runtime: {} };
    });
    await page.setUserAgent(
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/121.0.0.0 Safari/537.36'
    );
    await page.setExtraHTTPHeaders({ 'Accept-Language': 'en-US,en;q=0.9' });
  }],

  async requestHandler({ page, request }) {
    const { type, query } = request.userData;

    // Block images/fonts only — keep XHR/fetch for comment loading
    await page.setRequestInterception(true);
    page.on('request', req => {
      if (['image', 'font'].includes(req.resourceType())) req.abort();
      else req.continue();
    });

    // ── SEARCH PAGE ───────────────────────────────────────────────────────────
    if (type === 'search') {
      log.info(`Searching: "${query}"`);

      try {
        await page.waitForSelector('ytd-video-renderer a#video-title, ytd-rich-item-renderer a#video-title', { timeout: 30000 });
      } catch {
        log.warning(`No results: "${query}"`);
        return;
      }

      // Scroll search results to get more videos
      await sleep(1500);
      for (let i = 0; i < 3; i++) {
        await page.evaluate(() => window.scrollBy(0, 1500));
        await sleep(800);
      }

      const videos = await page.evaluate((maxV) => {
        const els = document.querySelectorAll(
          'ytd-video-renderer a#video-title, ytd-rich-item-renderer a#video-title'
        );
        const results = [];
        els.forEach((el, i) => {
          if (i >= maxV) return;
          const href  = el.getAttribute('href') ?? '';
          const match = href.match(/[?&]v=([^&]+)/);
          if (!match) return;
          const card = el.closest('ytd-video-renderer, ytd-rich-item-renderer');
          // Channel name
          const chEl = card?.querySelector('ytd-channel-name a, .ytd-channel-name yt-formatted-string');
          // View count + date meta
          const metaSpans = card?.querySelectorAll('#video-info span, ytd-video-meta-block #metadata-line span') ?? [];
          const metaParts = Array.from(metaSpans).map(s => s.textContent?.trim()).filter(Boolean);
          results.push({
            videoId: match[1],
            title:   el.textContent.trim(),
            channel: chEl?.textContent?.trim() ?? '',
            views:   metaParts[0] ?? '',
            date:    metaParts[1] ?? '',
          });
        });
        return results;
      }, maxVideosPerQuery);

      log.info(`  ${videos.length} videos queued`);

      for (const v of videos) {
        if (seenVideoIds.has(v.videoId)) continue;
        seenVideoIds.add(v.videoId);
        await Actor.addRequests([{
          url: `https://www.youtube.com/watch?v=${v.videoId}`,
          userData: { type: 'video', ...v, searchQuery: query },
        }]);
      }
    }

    // ── VIDEO PAGE ────────────────────────────────────────────────────────────
    else if (type === 'video') {
      const { videoId, title: videoTitle, channel, searchQuery, views, date } = request.userData;
      log.info(`  Mining: "${videoTitle?.slice(0, 65)}" [${views}]`);

      // ── Intercept YouTube internal API responses ──────────────────────────
      const interceptedComments = [];

      page.on('response', async (response) => {
        const url = response.url();
        if (!url.includes('youtubei/v1/next')) return;
        try {
          const json = await response.json();
          const batch = parseCommentBatch(json);
          if (batch.length > 0) {
            interceptedComments.push(...batch);
            log.debug(`    API intercept: +${batch.length} (total: ${interceptedComments.length})`);
          }
        } catch { /* non-JSON response, skip */ }
      });

      // Wait for page load
      try {
        await page.waitForSelector('#title h1, h1.ytd-watch-metadata', { timeout: 30000 });
      } catch {
        log.warning(`  Page load failed: ${videoId}`);
        return;
      }

      // Get video metadata from ytInitialData
      const ytMeta = await page.evaluate(() => {
        try { return window.ytInitialData ?? null; } catch { return null; }
      });
      const meta = extractVideoMeta(ytMeta);

      // ── Trigger comment loading via scroll ───────────────────────────────
      // Step 1: Scroll just past the video to trigger comment section init
      await page.evaluate(() => window.scrollTo(0, 500));
      await sleep(800);
      await page.evaluate(() => window.scrollTo(0, 900));
      await sleep(800);

      // Step 2: Wait for first comment thread
      let commentsVisible = false;
      for (let attempt = 0; attempt < 6; attempt++) {
        try {
          await page.waitForSelector('ytd-comment-thread-renderer', { timeout: 6000 });
          commentsVisible = true;
          break;
        } catch {
          await page.evaluate(() => window.scrollBy(0, 600));
          await sleep(900);
        }
      }

      if (!commentsVisible) {
        log.warning(`  Comments section not visible: ${videoId}`);
        // Save description if available
        if (meta.description.length > 30) {
          await saveVideoDescription({ videoId, videoTitle, channel, searchQuery, views, date, meta });
        }
        return;
      }

      // Step 3: Keep scrolling until maxComments reached or no new comments
      let prevCount = 0;
      let stuckRounds = 0;

      while (stuckRounds < 4) {
        // Check DOM count
        const currCount = await page.evaluate(() =>
          document.querySelectorAll('ytd-comment-thread-renderer').length
        );

        // Also check intercepted count
        const totalCaptured = Math.max(currCount, interceptedComments.length);

        if (totalCaptured >= maxCommentsPerVideo) {
          log.info(`    Reached max: ${totalCaptured} comments`);
          break;
        }

        if (currCount === prevCount) {
          stuckRounds++;
        } else {
          stuckRounds = 0;
          prevCount = currCount;
        }

        await page.evaluate(() => window.scrollBy(0, 2500));
        await sleep(1000);
      }

      // Wait for any final API calls to complete
      await sleep(1500);

      // ── Extract comments ─────────────────────────────────────────────────
      let comments = [];

      if (interceptedComments.length >= 5) {
        // Use API-intercepted data (structured, clean)
        log.info(`    Using API intercept: ${interceptedComments.length} comments`);
        comments = interceptedComments.slice(0, maxCommentsPerVideo);
      } else {
        // DOM fallback
        log.info(`    API intercept low (${interceptedComments.length}), using DOM fallback`);
        comments = await page.evaluate((maxC, minLen) => {
          const threads = document.querySelectorAll('ytd-comment-thread-renderer');
          const results = [];
          threads.forEach((el, i) => {
            if (i >= maxC) return;
            const textEl  = el.querySelector('#content-text');
            const likeEl  = el.querySelector('#vote-count-middle');
            const repEl   = el.querySelector('#replies-count');
            const authEl  = el.querySelector('#author-text span');
            const timeEl  = el.querySelector('.published-time-text a');
            const text    = textEl?.innerText?.trim() ?? '';
            if (text.length < minLen) return;
            results.push({
              id:          '',
              text:        text.slice(0, 1500),
              author:      authEl?.innerText?.trim() ?? 'Anonymous',
              likes:       parseInt(likeEl?.innerText?.replace(/\D/g, '') ?? '0') || 0,
              reply_count: parseInt(repEl?.innerText?.replace(/\D/g, '') ?? '0') || 0,
              published:   timeEl?.innerText?.trim() ?? '',
              is_pinned:   !!el.querySelector('#pinned-comment-badge'),
              is_hearted:  !!el.querySelector('#creator-heart'),
              is_reply:    false,
            });
          });
          return results;
        }, maxCommentsPerVideo, minCommentLength);
      }

      log.info(`    ${comments.length} comments | scoring...`);

      // ── Score & save ─────────────────────────────────────────────────────
      let painCount = 0;
      let savedCount = 0;

      for (const c of comments) {
        if (!c.text || c.text.length < minCommentLength) continue;

        const scoring = scoreComment(c.text);

        if (scoring.score < minPainScore) continue;
        if (saveOnlyPain && !scoring.is_pain) continue;

        await Actor.pushData({
          source:          'YouTube',
          record_type:     'comment',
          video_id:        videoId,
          video_title:     videoTitle,
          channel,
          views,
          published_date:  date || meta.publishDate,
          search_query:    searchQuery,
          video_url:       `https://youtube.com/watch?v=${videoId}`,

          // Comment data
          comment_id:      c.id,
          author:          c.author,
          comment_text:    c.text,
          likes:           c.likes,
          reply_count:     c.reply_count,
          comment_date:    c.published,
          is_pinned:       c.is_pinned,
          is_hearted:      c.is_hearted,
          is_reply:        c.is_reply,

          // Scoring
          pain_score:      scoring.score,
          pain_signal:     scoring.signal,
          pain_categories: scoring.categories,
          is_pain:         scoring.is_pain,
          is_question:     scoring.is_question,
          is_praise:       scoring.is_praise,

          scraped_at:      new Date().toISOString(),
        });

        savedCount++;
        if (scoring.is_pain) painCount++;
      }

      log.info(`    Saved: ${savedCount} | Pain: ${painCount} | Video: "${videoTitle?.slice(0, 55)}"`);

      // Save video description too
      if (meta.description.length > 30) {
        await saveVideoDescription({ videoId, videoTitle, channel, searchQuery, views, date, meta });
      }
    }
  },

  failedRequestHandler({ request, error }) {
    log.error(`FAILED: ${request.url} | ${error.message}`);
  },
});

// ─── Helper: save video description as separate record ────────────────────────

async function saveVideoDescription({ videoId, videoTitle, channel, searchQuery, views, date, meta }) {
  const scoring = scoreComment(meta.description);
  await Actor.pushData({
    source:          'YouTube',
    record_type:     'video_description',
    video_id:        videoId,
    video_title:     videoTitle,
    channel,
    views,
    published_date:  date || meta.publishDate,
    view_count:      meta.viewCount,
    like_count:      meta.likeCount,
    search_query:    searchQuery,
    video_url:       `https://youtube.com/watch?v=${videoId}`,
    comment_text:    meta.description.slice(0, 3000),
    pain_score:      scoring.score,
    pain_signal:     scoring.signal,
    pain_categories: scoring.categories,
    is_pain:         scoring.is_pain,
    scraped_at:      new Date().toISOString(),
  });
}

// ─── Run ─────────────────────────────────────────────────────────────────────

const requests = allQueries.map(query => ({
  url: `https://www.youtube.com/results?search_query=${encodeURIComponent(query)}`,
  userData: { type: 'search', query },
}));

log.info(`\nQueuing ${requests.length} YouTube searches...`);
await crawler.run(requests);

log.info('\nDone. Results in Apify Dataset.');
log.info('Filter by pain_signal = "high_pain" for the best leads.');
await Actor.exit();
